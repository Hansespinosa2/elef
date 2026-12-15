require "test_helper"
require_relative "../../db/migrate/20261201090000_add_large_library_search_metadata"

class AddLargeLibrarySearchMetadataTest < ActiveSupport::TestCase
  setup do
    @migration = AddLargeLibrarySearchMetadata.new
    @workspace = Workspace.default
  end

  test "backfill materializes portable search headings aliases and document links" do
    work = Document.create!(
      workspace: @workspace,
      title: "Current title",
      source: <<~MARKDOWN
        ---
        elef_aliases: ["Previous title"]
        ---
        # Searchable heading

        See [[Related document]].
      MARKDOWN
    )

    @migration.send(:backfill_derived_metadata_for, work)
    work.reload

    assert_equal 1, work.derived_metadata_version
    assert_includes work.search_headings_raw, "# Searchable heading"
    assert_equal work.search_headings_raw.bytesize, work.search_headings_bytes
    assert_includes work.search_aliases_raw, "Previous title"
    assert_includes work.search_aliases, WorkSearchText.normalize("Current title")
    assert_equal 1, DocumentLink.where(source_work_id: work.id).count
    link = DocumentLink.find_by!(source_work_id: work.id)
    assert_equal "Related document", link.link_title
    assert_equal "Related document", link.target_token
  end

  test "backfill search projection excludes comment text and projects excerpts" do
    work = Document.create!(
      workspace: @workspace,
      title: "Comment projection",
      source: "# Visible heading\n\nVisible<!-- private needle -->Tail\n# <!-- hidden heading needle -->Public heading"
    )

    @migration.send(:backfill_derived_metadata_for, work)
    work.reload

    assert work.search_comment_projection_complete
    assert_not_includes work.search_content, "private"
    assert_not_includes work.search_headings_raw, "hidden heading needle"
    assert_operator JSON.parse(work.search_source_removed_ranges).length, :>, 0
    assert_empty WorkSearch.call("private needle", workspace: @workspace)
    assert_empty WorkSearch.call("hidden heading needle", workspace: @workspace)

    result = WorkSearch.call("visibletail", workspace: @workspace).sole
    assert_includes result[:context].downcase, "visibletail"
    assert_not_includes result[:context], "private"
  end

  test "backfill marks comment projection incomplete when source exceeds renderer bounds" do
    work = Document.create!(workspace: @workspace, title: "Oversized comments", source: "small")
    source = "# Public heading\n#{'x' * 40}<!-- hidden oversized needle -->"
    Work.where(id: work.id).update_all(source: source)

    stub_const(Source::JavascriptRenderer, :MAX_RENDER_BYTES, 32) do
      @migration.send(:backfill_derived_metadata_for, work.reload)
    end

    work.reload
    assert_not work.search_comment_projection_complete
    assert_equal "", work.search_content
    assert_equal "", work.search_headings_raw
    assert_empty WorkSearch.call("hidden oversized needle", workspace: @workspace)
  end

  test "document links restrict direct workspace deletion" do
    key = ActiveRecord::Base.connection.foreign_keys(:document_links)
      .find { |foreign_key| foreign_key.to_table == "workspaces" }

    assert_equal :restrict, key&.on_delete
  end

  test "PostgreSQL rejects Work writes from a process without the metadata callback" do
    skip unless ActiveRecord::Base.connection.adapter_name == "PostgreSQL"

    work = Document.create!(workspace: @workspace, title: "Writer guard", source: "# Original")
    ActiveRecord::Base.connection.select_value("SELECT set_config('elef.derived_metadata_writer', '', true)")

    assert_raises(ActiveRecord::StatementInvalid) do
      Work.transaction(requires_new: true) do
        Work.where(id: work.id).update_all(source: "# Stale writer")
      end
    end
    assert_equal "# Original", work.reload.source

    work.update!(source: "# Current writer")
    assert_equal "# Current writer", work.reload.source

    alias_record = DocumentAlias.create!(workspace: @workspace, work: work, alias_name: "Guarded alias")
    ActiveRecord::Base.connection.select_value("SELECT set_config('elef.derived_metadata_writer', '', true)")
    assert_raises(ActiveRecord::StatementInvalid) do
      DocumentAlias.transaction(requires_new: true) do
        DocumentAlias.where(id: alias_record.id).update_all(alias_name: "Stale alias writer")
      end
    end
    assert_equal "Guarded alias", alias_record.reload.alias_name
  end

  test "PostgreSQL link streaming closes source COPY before writing link batches" do
    skip unless ActiveRecord::Base.connection.adapter_name == "PostgreSQL"

    source = Array.new(1_100) { |index| "[[Target #{index}]]" }.join("\n")
    work = Document.create!(workspace: @workspace, title: "Large link stream", source: source)
    DocumentLink.where(source_work_id: work.id).delete_all

    complete = nil
    stub_const(DocumentLinks::SourceChunks, :CHUNK_BYTES, 64) do
      complete = @migration.send(:write_document_links_streaming, work.id, work.workspace_id)
    end

    assert complete
    assert_equal 1_100, DocumentLink.where(source_work_id: work.id).count
  end

  test "large streamed link sets are staged in bounded batches before insertion" do
    source = Array.new(1_100) { |index| "[[Staged target #{index}]]" }.join("\n")
    work = Document.create!(workspace: @workspace, title: "Staged link stream", source: source)
    DocumentLink.where(source_work_id: work.id).delete_all

    complete = nil
    stub_const(DocumentLinks::SourceChunks, :CHUNK_BYTES, 64) do
      complete = @migration.send(:write_document_links_streaming, work.id, work.workspace_id)
    end

    assert complete
    assert_equal 1_100, DocumentLink.where(source_work_id: work.id).count
  end

  test "PostgreSQL link source chunks convert once and slice bounded bytea rows" do
    source_chunks = DocumentLinks::SourceChunks.new(123)
    sql = source_chunks.send(:postgresql_chunk_copy_sql, '"works"', '"id"', 1024)

    assert_match(/convert_to\(source, 'UTF8'\)/i, sql)
    assert_match(/substring\(source_value\.value FROM/i, sql)
    assert_match(/int8send\(chunks\.start\)/i, sql)
    assert_match(/octet_length\(source_value\.value\)/i, sql)
    assert_equal 1, sql.scan(/convert_to\(/i).length
    refute_match(/source_encoded/i, sql)
    assert_match(/ORDER BY chunks\.start/i, sql)
    refute_match(/char_length\(/i, sql)
  end

  test "PostgreSQL short gram backfill preserves the Work lock version" do
    skip unless ActiveRecord::Base.connection.adapter_name == "PostgreSQL"

    work = Document.create!(workspace: @workspace, title: "Migration lock", source: "# Searchable")
    lock_version = work.reload.lock_version

    @migration.send(:backfill_derived_metadata_for, work)

    assert_equal lock_version, work.reload.lock_version
  end

  test "PostgreSQL overflow postings use comment-projected content" do
    skip unless ActiveRecord::Base.connection.adapter_name == "PostgreSQL"

    work = Document.create!(
      workspace: @workspace,
      title: "Projected overflow content",
      source: "ab<!-- removed -->cd"
    )

    stub_const(WorkSearchText, :MAX_NORMALIZED_SEARCH_BYTES, 2) do
      @migration.send(:backfill_derived_metadata_for, work)
      result = WorkSearch.call("abcd", workspace: @workspace).sole

      assert_equal work.id, result[:id]
      assert_equal "content", result[:matched_in]
    end
  end

  test "derived metadata write fails closed if the source changed after it was read" do
    work = Document.create!(workspace: @workspace, title: "Concurrent edit", source: "# Original")
    Work.where(id: work.id).update_all(source: "# Changed")

    result = @migration.send(:write_derived_metadata, work, {}, [], [], "{}")

    assert_equal false, result
    assert_equal "# Changed", work.reload.source
  end

  test "oversized front matter keeps aliases during migration backfill" do
    renderer = Source::JavascriptRenderer
    original_limit = renderer.const_get(:MAX_RENDER_BYTES)
    renderer.send(:remove_const, :MAX_RENDER_BYTES)
    renderer.const_set(:MAX_RENDER_BYTES, 64)
    work = Document.create!(
      workspace: @workspace,
      title: "Large migration front matter",
      source: "---\nnotes: #{'x' * 70_000}\nelef_aliases: [\"Large legacy migration title\"]\n---\n# Current title"
    )

    @migration.send(:backfill_derived_metadata_for, work)

    assert_includes JSON.parse(work.reload.search_aliases_raw), "Large legacy migration title"
  ensure
    renderer.send(:remove_const, :MAX_RENDER_BYTES) if renderer
    renderer.const_set(:MAX_RENDER_BYTES, original_limit) if renderer && original_limit
  end

  test "oversized-source backfill streams portable aliases beyond its preview prefix" do
    work = Document.create!(workspace: @workspace, title: "Late portable alias", source: "small")
    source = "---\nnotes: #{'x' * 300_000}\nelef_aliases: [\"Alias beyond prefix\"]\n---\n# Current title"
    Work.where(id: work.id).update_all(source: source)

    stub_const(AddLargeLibrarySearchMetadata, :MAX_SEARCH_SOURCE_BYTES, 8) do
      stub_const(AddLargeLibrarySearchMetadata, :OVERSIZED_METADATA_PREFIX_CHARS, 128) do
        assert @migration.send(:backfill_work_by_id, work.id)
      end
    end

    assert_includes JSON.parse(work.reload.search_aliases_raw), "Alias beyond prefix"
  end

  test "operator rebuild entry point restores search and backlink projections" do
    target = Document.create!(workspace: @workspace, title: "Rebuild target", source: "# Target")
    source = Document.create!(
      workspace: @workspace,
      title: "Projection source",
      source: "# Projection source\n\nProjectionRebuildNeedle\n\n[[Rebuild target]]"
    )
    updates = { search_content: "", document_link_tokens: "[]" }
    updates[:search_content_vector] = nil if source.has_attribute?(:search_content_vector)
    Work.where(id: source.id).update_all(updates)
    DocumentLink.where(source_work_id: source.id).delete_all
    WorkSearchShortGram.where(work_id: source.id).delete_all

    AddLargeLibrarySearchMetadata.rebuild_derived_metadata!

    assert WorkSearch.call("ProjectionRebuildNeedle", workspace: @workspace)
      .any? { |result| result[:id] == source.id }
    assert_equal [source.id], target.incoming_backlinks.pluck(:id)
  end

  test "source above the search budget gets bounded reader metadata without postings" do
    work = Document.create!(workspace: @workspace, title: "Huge legacy source", source: "small")
    target = Document.create!(workspace: @workspace, title: "Late target", source: "target")
    source = "intro\n" + ("x" * 40) + "\n[[Late target]]"
    Work.where(id: work.id).update_all(source: source)

    stub_const(AddLargeLibrarySearchMetadata, :MAX_SEARCH_SOURCE_BYTES, 8) do
      stub_const(AddLargeLibrarySearchMetadata, :OVERSIZED_METADATA_PREFIX_CHARS, 16) do
        stub_const(WorkSearch, :MAX_SEARCH_SOURCE_BYTES, 8) do
          stub_const(DocumentLinks::SourceChunks, :CHUNK_BYTES, 16) do
            assert @migration.send(:backfill_work_by_id, work.id)
          end
          work.reload
          assert_equal 1, work.derived_metadata_version
          assert_equal source.bytesize, work.search_source_bytes
          assert_equal "", work.search_content
          assert_equal "", work.search_headings
          assert_equal 12, work.search_overflow_mask & 12
          assert_equal ["Late target"], DocumentLink.where(source_work_id: work.id).pluck(:link_title)
          assert_equal source, work.source
          assert_includes work.outgoing_link_tokens.map(&:title), "Late target"
          assert_includes target.incoming_backlinks.map(&:id), work.id
        end
      end
    end
  end

  test "an over-budget Markdown line leaves a visible incomplete link-index warning" do
    work = Document.create!(workspace: @workspace, title: "Legacy long line", source: "small")
    source = "intro\n" + ("x" * 40) + " [[Late target]]"
    Work.where(id: work.id).update_all(source: source)

    stub_const(AddLargeLibrarySearchMetadata, :MAX_SEARCH_SOURCE_BYTES, 8) do
      stub_const(AddLargeLibrarySearchMetadata, :OVERSIZED_METADATA_PREFIX_CHARS, 16) do
        stub_const(DocumentLinks::Parser, :MAX_STREAMING_LINE_BYTES, 16) do
          stub_const(DocumentLinks::SourceChunks, :CHUNK_BYTES, 16) do
            assert @migration.send(:backfill_work_by_id, work.id)
          end
        end
      end
    end

    work.reload
    assert_empty DocumentLink.where(source_work_id: work.id)
    assert_includes work.preview_warnings, AddLargeLibrarySearchMetadata::INCOMPLETE_LINK_INDEX_WARNING
  end

  test "backfill stops staging links at the total per-Work disk budget" do
    work = Document.create!(workspace: @workspace, title: "Legacy link volume", source: "small")
    source = Array.new(80) { |index| "[[Linked target #{index}]]" }.join("\n")
    Work.where(id: work.id).update_all(source: source)

    stub_const(AddLargeLibrarySearchMetadata, :MAX_SEARCH_SOURCE_BYTES, 8) do
      stub_const(AddLargeLibrarySearchMetadata, :OVERSIZED_METADATA_PREFIX_CHARS, 16) do
        stub_const(AddLargeLibrarySearchMetadata, :MAX_DOCUMENT_LINK_STAGING_BYTES, 1) do
          stub_const(DocumentLinks::SourceChunks, :CHUNK_BYTES, 16) do
            assert @migration.send(:backfill_work_by_id, work.id)
          end
        end
      end
    end

    work.reload
    assert_empty DocumentLink.where(source_work_id: work.id), "an over-budget rebuild must not install a partial link index"
    assert_includes work.preview_warnings, AddLargeLibrarySearchMetadata::INCOMPLETE_LINK_INDEX_WARNING
  end
end

class AddLargeLibrarySearchMetadataUpTest < ActiveSupport::TestCase
  self.use_transactional_tests = false

  test "up repairs an interrupted index step and backfills existing works" do
    migration = AddLargeLibrarySearchMetadata.new
    workspace = Workspace.default
    work = Document.create!(
      workspace: workspace,
      title: "Migration retry alias",
      source: "---\nelef_aliases: [\"Migration retry legacy title\"]\n---\n# Current migration title"
    )
    db = ActiveRecord::Base.connection
    index_name = db.adapter_name == "PostgreSQL" ?
      "index_works_search_title_trgm" : "index_works_for_library_order"

    db.remove_index(:works, name: index_name) if db.index_exists?(:works, name: index_name)
    db.remove_column(:works, :search_sort_title) if db.column_exists?(:works, :search_sort_title)
    db.schema_cache.clear!
    Work.reset_column_information

    migration.up

    assert db.index_exists?(:works, name: index_name)
    assert db.column_exists?(:works, :search_sort_title)
    Work.reset_column_information
    assert_equal 1, work.reload.derived_metadata_version
    assert_includes JSON.parse(work.search_aliases_raw), "Migration retry legacy title"
  ensure
    if db
      db.add_column(:works, :search_sort_title, :text, null: false, default: "") unless db.column_exists?(:works, :search_sort_title)
      unless db.index_exists?(:works, name: index_name)
        if db.adapter_name == "PostgreSQL"
          db.add_index(:works, :search_title, name: index_name, using: :gin, opclass: :gin_trgm_ops)
        else
          db.add_index(:works, [:workspace_id, :kind, :updated_at, :id], name: index_name)
        end
      end
      db.schema_cache.clear!
      Work.reset_column_information
    end
    if work&.persisted?
      DocumentLink.where(source_work_id: work.id).delete_all if ActiveRecord::Base.connection.data_source_exists?("document_links")
      work.destroy!
    end
  end

  test "up retries a Work changed while its derived metadata is being rendered" do
    migration = AddLargeLibrarySearchMetadata.new
    workspace = Workspace.default
    work = Document.create!(workspace: workspace, title: "Migration CAS retry", source: "# Original")
    target = Document.create!(workspace: workspace, title: "Fresh target", source: "# Target")
    current_source = "# Current\n\nRacedNeedle [[Fresh target]]"
    original_writer = migration.method(:write_derived_metadata)
    attempts = 0
    migration.define_singleton_method(:write_derived_metadata) do |candidate, *arguments, **keywords|
      if candidate.id == work.id
        attempts += 1
        if attempts == 1
          Work.find(candidate.id).update!(source: current_source)
        end
      end
      original_writer.call(candidate, *arguments, **keywords)
    end

    migration.up
    Work.reset_column_information
    work.reload

    assert_operator attempts, :>=, 2
    assert_equal 1, work.derived_metadata_version
    assert_includes work.search_content, "racedneedle"
    link = DocumentLink.find_by!(source_work_id: work.id)
    assert_equal "Fresh target", link.link_title
    assert_equal target.id, Work.find_by!(workspace_id: workspace.id, title: link.link_title).id
  ensure
    DocumentLink.where(source_work_id: work.id).delete_all if work&.id && ActiveRecord::Base.connection.data_source_exists?("document_links")
    work&.destroy! if work&.persisted?
    target&.destroy! if target&.persisted?
  end

  test "PostgreSQL releases the writer guard lock before scanning Works" do
    skip unless ActiveRecord::Base.connection.adapter_name == "PostgreSQL"

    migration = AddLargeLibrarySearchMetadata.new
    work = Document.create!(workspace: Workspace.default, title: "Migration unlocked backfill", source: "# Original")
    original_backfill_work_by_id = migration.method(:backfill_work_by_id)
    writer_probe = Queue.new
    migration.define_singleton_method(:backfill_work_by_id) do |id|
      if id == work.id && writer_probe.empty?
        writer = Thread.new do
          ActiveRecord::Base.connection_pool.with_connection do |connection|
            connection.execute("SET lock_timeout = '2s'")
            begin
              Work.find(id).update!(title: "Migration concurrent writer")
            ensure
              connection.execute("RESET lock_timeout")
            end
          end
        end
        writer.value
        writer_probe << true
      end
      original_backfill_work_by_id.call(id)
    end

    migration.up

    assert writer_probe.pop
    assert_equal "Migration concurrent writer", work.reload.title
    assert_equal 1, work.derived_metadata_version
  ensure
    work&.destroy! if work&.persisted?
  end
end
