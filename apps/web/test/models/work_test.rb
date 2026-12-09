require "test_helper"
require "timeout"

class WorkTest < ActiveSupport::TestCase
  test "uses the presentation work type by default and validates subclass types" do
    assert_equal "presentation", Presentation.new.work_type
    assert_equal "document", Document.new.work_type
    assert_equal "Notes", Document.create!(source: "# Notes").title
    assert Presentation.new(title: "Work", source: "# Work").valid?
    refute Presentation.new(title: "Wrong", source: "# Wrong", work_type: "document").valid?
    refute Document.new(title: "Wrong", source: "# Wrong", work_type: "presentation").valid?
  end

  test "updates a document title when its first heading changes" do
    document = Document.create!(source: "# First title\n\nBody")

    document.update!(source: "# Updated title\n\nBody")

    assert_equal "Updated title", document.title
  end

  test "alias refresh keeps the Work instance returned from create current for saves" do
    document = Document.create!(workspace: Workspace.default, title: "Initial alias", source: "# Initial alias")
    original_lock_version = document.lock_version

    document.update!(source: "# Updated alias\n\nBody")

    assert_equal original_lock_version + 1, document.lock_version
    assert_equal "Updated alias", document.reload.title
  end

  test "PostgreSQL short gram synchronization preserves optimistic locking across repeated saves" do
    skip unless ActiveRecord::Base.connection.adapter_name == "PostgreSQL"

    document = Document.create!(workspace: Workspace.default, title: "Short gram lock", source: "# Initial")
    assert_equal document.lock_version, document.reload.lock_version
    original_lock_version = document.lock_version

    document.update!(source: "# First update\n\nqz")

    assert_equal original_lock_version + 1, document.lock_version
    assert_equal document.revision_token, document.reload.revision_token
    document.update!(title: "Second update")
    assert_equal document.lock_version, document.reload.lock_version
  end

  test "a renderer error still saves source and refreshes current search and link data" do
    old_target = Document.create!(title: "Old link target", source: "# Old")
    new_target = Document.create!(title: "New link target", source: "# New")
    document = Document.create!(title: "Fallback source", source: "# Before\n\n[[Old link target]]")
    updated_source = "---\nelef_aliases: [\"Previous fallback title\"]\n---\n# After\n\n[[New link target]]"

    renderer = Source::JavascriptRenderer
    original_renderer = renderer.method(:work_metadata)
    renderer.define_singleton_method(:work_metadata) do |*_args, **_kwargs|
      raise "injected metadata renderer failure"
    end
    begin
      assert document.update(source: updated_source)
    ensure
      renderer.define_singleton_method(:work_metadata, original_renderer)
    end

    document.reload
    assert_includes document.search_content, "new link target"
    assert_equal "# After", document.search_headings_raw
    assert_includes JSON.parse(document.search_aliases_raw), "Previous fallback title"
    assert_equal ["New link target"], document.outgoing_link_tokens.map(&:title)
    assert_equal ["New link target"], DocumentLink.where(source_work_id: document.id).pluck(:target_token)
    assert old_target.persisted?
    assert new_target.persisted?
  end

  test "portable and database aliases refresh together across alias and title changes" do
    document = Document.create!(
      title: "Initial title",
      source: "---\nelef_aliases: [\"Portable older title\"]\n---\n# Initial title"
    )
    database_alias = document.document_aliases.create!(workspace: document.workspace, alias_name: "Database alias")

    assert_includes JSON.parse(document.reload.search_aliases_raw), "Portable older title"
    assert_includes document.search_aliases, "database alias"

    database_alias.destroy!
    document.update!(title: "Renamed title")

    raw_aliases = JSON.parse(document.reload.search_aliases_raw)
    assert_includes raw_aliases, "Portable older title"
    refute_includes raw_aliases, "Database alias"
    assert_includes document.search_aliases, "renamed title"
  end

  test "title saves use the latest aliases on an already loaded Work" do
    document = Document.create!(workspace: Workspace.default, title: "Initial title", source: "# Initial title")
    stale_document = Document.find(document.id)
    document.document_aliases.create!(workspace: document.workspace, alias_name: "Concurrent alias")

    stale_document.update!(title: "Renamed title")

    assert_includes JSON.parse(stale_document.reload.search_aliases_raw), "Concurrent alias"
    assert_equal document.id, WorkSearch.call("Concurrent alias", workspace: document.workspace).sole[:id]
  end

  test "large documents derive titles and portable keys without sending full source through V8" do
    renderer = Source::JavascriptRenderer
    original_limit = renderer.const_get(:MAX_RENDER_BYTES)
    renderer.send(:remove_const, :MAX_RENDER_BYTES)
    renderer.const_set(:MAX_RENDER_BYTES, 64)
    source = "---\nelef_document_key: \"large-key\"\n---\n# Large title\n\n" + ("body text.\n" * 12)
    begin
      document = Document.create!(source: source)
      assert_equal "Large title", document.title
      assert_equal "large-key", document.document_key

      updated_source = source.sub("Large title", "Updated large title")
      document.update!(source: updated_source)

      assert_equal "Updated large title", document.title
      assert_equal "large-key", document.document_key
      updated = Source::Document.with_front_matter_value(document.source, "theme", "dark")
      assert_includes updated, "theme: dark"
      assert updated.end_with?(document.source.split("# Updated large title", 2).last)
      assert_includes Source::Document.replace_first_h1(document.source, "Renamed title"), "# Renamed title"
    ensure
      renderer.send(:remove_const, :MAX_RENDER_BYTES)
      renderer.const_set(:MAX_RENDER_BYTES, original_limit)
    end
  end

  test "legacy sources above the renderer limit use a bounded reader preview" do
    document = Document.create!(
      workspace: Workspace.default,
      title: "Legacy large document",
      source: "# Legacy preview\n\n#{'visible text. ' * 20}LegacyTailMarker"
    )
    renderer = Source::JavascriptRenderer
    original_limit = renderer.const_get(:MAX_RENDER_BYTES)
    renderer.send(:remove_const, :MAX_RENDER_BYTES)
    renderer.const_set(:MAX_RENDER_BYTES, 64)

    assert document.reader_preview_limited?
    html = document.preview_html
    assert_includes html, "Legacy preview"
    refute_includes html, "LegacyTailMarker"

    document.update!(title: "Metadata only rename")
    assert_equal "Metadata only rename", document.reload.title
  ensure
    renderer.send(:remove_const, :MAX_RENDER_BYTES) if renderer
    renderer.const_set(:MAX_RENDER_BYTES, original_limit) if renderer && original_limit
  end

  test "title-only saves preserve large content normalization and sparse offsets" do
    document = Document.create!(workspace: Workspace.default, title: "Large source before", source: "small")
    source = "Repeated large body content.\n" * 32_000
    original_content = WorkSearchText.normalize_with_limit(source).first
    original_offsets = JSON.generate([[0, 0, false]])
    Work.where(id: document.id).update_all(
      source: source,
      search_content: original_content,
      search_source_bytes: source.bytesize,
      search_offsets: original_offsets
    )
    document.reload
    original_normalize = WorkSearchText.method(:normalize_with_limit)
    original_source_offsets = WorkSearchText.method(:source_offsets)
    WorkSearchText.define_singleton_method(:normalize_with_limit) do |value, **options|
      raise "title-only save normalized the complete source" if value.to_s.bytesize > 4_096

      original_normalize.call(value, **options)
    end
    WorkSearchText.define_singleton_method(:source_offsets) do |value|
      raise "title-only save rebuilt source offsets" if value.to_s.bytesize > 4_096

      original_source_offsets.call(value)
    end

    document.update!(title: "Large source after")

    assert_equal source.bytesize, document.reload.search_source_bytes
    assert_equal original_content, document.search_content
    assert_equal original_offsets, document.search_offsets
  ensure
    WorkSearchText.define_singleton_method(:normalize_with_limit, original_normalize) if original_normalize
    WorkSearchText.define_singleton_method(:source_offsets, original_source_offsets) if original_source_offsets
  end

  test "PostgreSQL title-only saves rebuild only title and alias search grams" do
    skip unless ActiveRecord::Base.connection.adapter_name == "PostgreSQL"

    document = Document.create!(
      workspace: Workspace.default,
      title: "Large gram source before",
      source: "repeated body content\n" * 8_000
    )
    content_grams = WorkSearchShortGram.where(work_id: document.id, field: "search_content").pluck(:gram)
    content_vector = document.reload[:search_content_vector]
    search_alias_version = document.reload.search_alias_version
    original_insert = WorkSearchShortGrams.method(:insert_for_work!)
    rebuilt_fields = []
    WorkSearchShortGrams.define_singleton_method(:insert_for_work!) do |**arguments|
      rebuilt_fields.concat(arguments.fetch(:fields).keys)
      original_insert.call(**arguments)
    end

    document.update!(title: "Large gram source after")

    assert_equal ["search_title", "search_aliases"], rebuilt_fields
    assert_equal content_grams, WorkSearchShortGram.where(work_id: document.id, field: "search_content").pluck(:gram)
    assert_equal search_alias_version + 1, document.reload.search_alias_version
    assert_includes JSON.parse(document.search_aliases_raw), "Large gram source after"
    assert_equal content_vector, document.reload[:search_content_vector]
  ensure
    WorkSearchShortGrams.define_singleton_method(:insert_for_work!, original_insert) if original_insert
  end

  test "document title changes materialize the new alias before its commit refresh" do
    document = Document.create!(
      workspace: Workspace.default,
      title: "Large source title before",
      source: "stable document body"
    )
    search_alias_version = document.reload.search_alias_version

    document.update!(title: "Large source title after")
    document.reload

    assert_includes JSON.parse(document.search_aliases_raw), "Large source title after"
    assert_equal search_alias_version + 1, document.search_alias_version
  end

  test "PostgreSQL saves skip oversized optional tsvectors and retain exact search" do
    skip unless ActiveRecord::Base.connection.adapter_name == "PostgreSQL"

    last_term = nil
    source = Array.new(100_000) do |index|
      last_term = "word#{index.to_s(36).rjust(8, '0')}"
    end.join(" ")
    document = Document.create!(workspace: Workspace.default, title: "Large vector document", source: source)

    document.reload
    assert_empty document[:search_content_vector]
    result = WorkSearch.call(last_term, workspace: document.workspace).sole
    assert_equal document.id, result[:id]
    assert_equal "content", result[:matched_in]
  end

  test "source writes use the shared bound while legacy title edits remain available" do
    legacy = Document.create!(
      workspace: Workspace.default,
      title: "Legacy source",
      source: "# Legacy source\n#{'x' * 80}"
    )
    original_limit = Work.const_get(:MAX_SOURCE_BYTES)
    Work.send(:remove_const, :MAX_SOURCE_BYTES)
    Work.const_set(:MAX_SOURCE_BYTES, 64)
    oversized = Document.new(
      workspace: Workspace.default,
      title: "Too large",
      source: "# Too large\n#{'x' * 80}"
    )

    refute oversized.save
    assert_includes oversized.errors[:source].join, "source limit"

    assert legacy.update(title: "Legacy metadata edit")
    assert_equal "Legacy metadata edit", legacy.reload.title
  ensure
    Work.send(:remove_const, :MAX_SOURCE_BYTES) if Work.const_defined?(:MAX_SOURCE_BYTES, false)
    Work.const_set(:MAX_SOURCE_BYTES, original_limit) if original_limit
  end

  test "oversized front matter keeps portable aliases after the former 64 KiB scan window" do
    renderer = Source::JavascriptRenderer
    original_limit = renderer.const_get(:MAX_RENDER_BYTES)
    renderer.send(:remove_const, :MAX_RENDER_BYTES)
    renderer.const_set(:MAX_RENDER_BYTES, 64)
    source = "---\nnotes: #{'x' * 70_000}\nelef_aliases: [\"Older searchable title\"]\n---\n# Current title\n"
    begin
      document = Document.create!(source: source)

      assert_includes JSON.parse(document.reload.search_aliases_raw), "Older searchable title"
      result = WorkSearch.call("Older searchable", workspace: document.workspace).sole
      assert_equal document.id, result[:id]
      assert_equal "alias", result[:matched_in]
    ensure
      renderer.send(:remove_const, :MAX_RENDER_BYTES)
      renderer.const_set(:MAX_RENDER_BYTES, original_limit)
    end
  end

  test "over-limit rename keeps Unicode-whitespace-indented fenced headings unchanged" do
    renderer = Source::JavascriptRenderer
    original_limit = renderer.const_get(:MAX_RENDER_BYTES)
    renderer.send(:remove_const, :MAX_RENDER_BYTES)
    renderer.const_set(:MAX_RENDER_BYTES, 64)
    begin
      ["\u00a0", "\ufeff"].each do |indent|
        source = "x" * 65 + "\n#{indent}```\n# Hidden code heading\n#{indent}```\n# Real heading\n"
        renamed = Source::Document.replace_first_h1(source, "Renamed")

        assert_includes renamed, "\n# Hidden code heading\n"
        assert_includes renamed, "\n# Renamed\n"
        refute_includes renamed, "# Real heading"
      end
    ensure
      renderer.send(:remove_const, :MAX_RENDER_BYTES)
      renderer.const_set(:MAX_RENDER_BYTES, original_limit)
    end
  end

  test "preserves the exact first heading as a new document title" do
    document = Document.create!(source: "# Notes: one\n\nBody")

    assert_equal "Notes: one", document.title
  end

  test "library projections resolve appearance without loading Markdown source" do
    presentation = Presentation.create!(source: "---\ntheme: dark\n---\n# Cached appearance")
    projection = Presentation.select(:id, :workspace_id, :kind, :derived_metadata_version, :presentation_card_preview)
      .find(presentation.id)

    assert_equal "dark", projection.theme

    projection.update_columns(presentation_card_preview: "{}", derived_metadata_version: 0)
    legacy_projection = Presentation.select(:id, :workspace_id, :kind, :derived_metadata_version, :presentation_card_preview)
      .find(presentation.id)
    default_theme = legacy_projection.workspace.default_theme

    assert_equal default_theme, legacy_projection.theme
  end

  test "source assignment bypasses the stale persisted appearance snapshot" do
    presentation = Presentation.create!(source: "---\ntheme: light\n---\n# Appearance")
    assert_equal "light", presentation.theme

    presentation.source = "---\ntheme: dark\n---\n# Appearance"

    assert_equal "dark", presentation.theme
    presentation.save!
    assert_equal "dark", presentation.theme
  end

  test "documents stay continuous while presentations split standalone separators" do
    source = "# Notes\n\nFirst\n\n---\n\nSecond"

    document = Document.new(title: "Notes", source: source)
    presentation = Presentation.new(title: "Work", source: source)

    assert_equal 1, document.slides.length
    assert_includes document.preview_html, "<hr"
    assert_equal 2, presentation.slides.length
    assert_equal :document, document.parsed_document.mode
    assert_equal :presentation, presentation.parsed_document.mode
  end

  test "documents render position directives without exposing the directive" do
    document = Document.new(
      title: "Positioned notes",
      source: ":::align{middle center}\n\nA centered note."
    )

    assert_includes document.preview_html, "document-block position-center position-middle"
    refute_includes document.preview_html, ":::align"
    assert_empty document.preview_warnings
  end

  test "document horizontal positioning does not create a vertical stage" do
    inline = Document.new(title: "Inline position", source: ":::align{left}\n\nA short note.")
    staged = Document.new(title: "Staged position", source: ":::align{middle center}\n\nA staged note.")

    refute_includes inline.preview_html, "position-vertical"
    assert_includes staged.preview_html, "position-vertical"
  end

  test "document previews retain the full source for shared A4 pagination" do
    document = Document.create!(
      title: "Budgeted preview",
      source: "# Budgeted preview\n\nOne.\n\nTwo.\n\nThree.\n\nFour."
    )

    html = document.preview_html

    %w[Budgeted One Two Three Four].each { |text| assert_includes html, text }
  end
end

class WorkAliasConcurrencyTest < ActiveSupport::TestCase
  self.use_transactional_tests = false

  test "stale alias refresh retries against the latest committed source" do
    old_source = "---\nelef_aliases: [\"Old portable alias\"]\n---\n# Old title"
    new_source = "---\nelef_aliases: [\"New portable alias\"]\n---\n# New title"
    document = Document.create!(workspace: Workspace.default, title: "Old title", source: old_source)
    entered_metadata = Queue.new
    continue_metadata = Queue.new
    renderer = Source::Document
    original_metadata = renderer.method(:portable_document_link_metadata)
    alias_thread = nil

    renderer.define_singleton_method(:portable_document_link_metadata) do |source|
      if source == old_source
        entered_metadata << true
        continue_metadata.pop
      end
      original_metadata.call(source)
    end

    alias_thread = Thread.new do
      ActiveRecord::Base.connection_pool.with_connection do
        DocumentAlias.create!(workspace: document.workspace, work: document, alias_name: "Database alias")
      end
    end
    Timeout.timeout(10) { entered_metadata.pop }

    document.update!(title: "New title", source: new_source)
    continue_metadata << true
    Timeout.timeout(10) { alias_thread.value }

    raw_aliases = JSON.parse(document.reload.search_aliases_raw)
    assert_includes raw_aliases, "New portable alias"
    assert_includes raw_aliases, "Database alias"
    refute_includes raw_aliases, "Old portable alias"
    assert_includes document.search_aliases, "new title"
    assert_includes document.search_aliases, "database alias"
    refute_includes document.search_aliases, "old portable alias"
  ensure
    continue_metadata << true if continue_metadata
    alias_thread&.join(10)
    renderer&.define_singleton_method(:portable_document_link_metadata, original_metadata) if renderer && original_metadata
    DocumentLink.where(source_work_id: document.id).delete_all if document&.id && ActiveRecord::Base.connection.data_source_exists?("document_links")
    Work.find_by(id: document.id)&.destroy! if document&.id
  end

  test "concurrent alias refreshes cannot write a stale alias snapshot last" do
    first_alias = "Concurrent alias one"
    second_alias = "Concurrent alias two"
    document = Document.create!(workspace: Workspace.default, title: "Concurrent aliases", source: "# Concurrent aliases")
    captured_old_snapshot = Queue.new
    continue_old_refresh = Queue.new
    normalize_mutex = Mutex.new
    old_snapshot_paused = false
    original_normalize = WorkSearchText.method(:normalize_with_limit)
    old_refresh_thread = nil

    WorkSearchText.define_singleton_method(:normalize_with_limit) do |value, byte_limit: WorkSearchText::MAX_NORMALIZED_SEARCH_BYTES|
      pause = normalize_mutex.synchronize do
        if !old_snapshot_paused && value.include?(first_alias) && !value.include?(second_alias)
          old_snapshot_paused = true
        end
      end
      if pause
        captured_old_snapshot << true
        continue_old_refresh.pop
      end
      original_normalize.call(value, byte_limit: byte_limit)
    end

    old_refresh_thread = Thread.new do
      ActiveRecord::Base.connection_pool.with_connection do
        DocumentAlias.create!(workspace: document.workspace, work: document, alias_name: first_alias)
      end
    end
    Timeout.timeout(10) { captured_old_snapshot.pop }

    DocumentAlias.create!(workspace: document.workspace, work: document, alias_name: second_alias)
    continue_old_refresh << true
    Timeout.timeout(10) { old_refresh_thread.value }

    raw_aliases = JSON.parse(document.reload.search_aliases_raw)
    assert_includes raw_aliases, first_alias
    assert_includes raw_aliases, second_alias
    assert_includes document.search_aliases, WorkSearchText.normalize(first_alias)
    assert_includes document.search_aliases, WorkSearchText.normalize(second_alias)
  ensure
    continue_old_refresh << true if continue_old_refresh
    old_refresh_thread&.join(10)
    WorkSearchText.define_singleton_method(:normalize_with_limit, original_normalize) if original_normalize
    DocumentLink.where(source_work_id: document.id).delete_all if document&.id && ActiveRecord::Base.connection.data_source_exists?("document_links")
    Work.find_by(id: document.id)&.destroy! if document&.id
  end
end
