require "digest"
require "tempfile"

class AddLargeLibrarySearchMetadata < ActiveRecord::Migration[8.1]
  disable_ddl_transaction!

  SEARCH_FIELDS = %w[search_title search_aliases search_headings search_content].freeze
  SEARCH_VECTOR_FIELDS = SEARCH_FIELDS.map { |field| "#{field}_vector" }.freeze
  MAX_SEARCH_SOURCE_BYTES = 256 * 1024 * 1024
  OVERSIZED_METADATA_PREFIX_CHARS = 256 * 1024
  MAX_DOCUMENT_LINK_STAGING_BYTES = 128 * 1024 * 1024
  INCOMPLETE_LINK_INDEX_WARNING = "Wiki link indexing was incomplete: a line exceeded 256 MiB or link staging exceeded 128 MiB. Split oversized lines or reduce the link count to restore complete backlinks.".freeze
  DOCUMENT_LINK_WRITE_BATCH_SIZE = 1_000
  DOCUMENT_LINK_WRITE_BATCH_BYTES = 4 * 1024 * 1024

  def self.rebuild_derived_metadata!
    new.send(:backfill_derived_metadata)
  end

  def up
    add_column_if_missing :works, :search_title, :text, null: false, default: ""
    add_column_if_missing :works, :search_title_display, :text, null: false, default: ""
    add_column_if_missing :works, :search_sort_title, :text, null: false, default: ""
    add_column_if_missing :works, :search_aliases, :text, null: false, default: ""
    add_column_if_missing :works, :search_aliases_raw, :text, null: false, default: "[]"
    add_column_if_missing :works, :search_headings, :text, null: false, default: ""
    add_column_if_missing :works, :search_headings_raw, :text, null: false, default: ""
    add_column_if_missing :works, :search_headings_bytes, :bigint, null: false, default: 0
    add_column_if_missing :works, :search_heading_offsets, :text, null: false, default: "[]"
    add_column_if_missing :works, :search_content, :text, null: false, default: ""
    add_column_if_missing :works, :search_source_bytes, :bigint, null: false, default: 0
    add_column_if_missing :works, :search_source_removed_ranges, :text, null: false, default: "[]"
    add_column_if_missing :works, :search_comment_projection_complete, :boolean, null: false, default: false
    add_column_if_missing :works, :search_overflow_mask, :integer, null: false, default: 0
    add_column_if_missing :works, :search_short_gram_overflow_mask, :integer, null: false, default: 0
    add_column_if_missing :works, :search_alias_version, :integer, null: false, default: 0
    add_column_if_missing :works, :search_offsets, :text, null: false, default: "[]"
    add_column_if_missing :works, :preview_warnings, :text, null: false, default: "[]"
    add_column_if_missing :works, :document_link_tokens, :text, null: false, default: "[]"
    add_column_if_missing :works, :derived_metadata_version, :integer, null: false, default: 0
    add_column_if_missing :works, :presentation_card_preview, :text, null: false, default: "{}"
    create_document_links
    create_short_gram_table
    create_search_overflow_chunks if postgresql?

    ensure_index :presentation_lineage_edges, :origin_revision_id,
      name: "index_presentation_lineage_edges_on_origin_revision_id"
    ensure_index :work_revisions, :parent_revision_id, name: "index_work_revisions_on_parent_revision_id"
    ensure_index :work_revisions, :base_revision_id, name: "index_work_revisions_on_base_revision_id"
    ensure_index :works, :latest_checkpoint_id, name: "index_works_on_latest_checkpoint_id"
    ensure_index :works, :published_release_id, name: "index_works_on_published_release_id"

    normalize_math_shortcut_workspace_id
    enable_extension "pg_trgm" if postgresql? && !extension_enabled?("pg_trgm")
    SEARCH_VECTOR_FIELDS.each { |field| add_column_if_missing :works, field, :tsvector if postgresql? }
    create_derived_indexes
    # The bounded per-Work backfill runs under the documented PostgreSQL write
    # barrier so no older app process can leave a row behind the cursor.
    backfill_derived_metadata
  end

  def down
    drop_derived_metadata_writer_guard
    remove_index :works, name: "index_works_for_library_order", if_exists: true
    remove_index :works, name: "index_works_for_search_overflow", if_exists: true
    remove_index :works, name: "index_works_for_search_short_gram_overflow", if_exists: true
    remove_index :presentation_lineage_edges, name: "index_presentation_lineage_edges_on_origin_revision_id", if_exists: true
    remove_index :work_revisions, name: "index_work_revisions_on_parent_revision_id", if_exists: true
    remove_index :work_revisions, name: "index_work_revisions_on_base_revision_id", if_exists: true
    remove_index :works, name: "index_works_on_latest_checkpoint_id", if_exists: true
    remove_index :works, name: "index_works_on_published_release_id", if_exists: true
    drop_table :document_links, if_exists: true
    drop_table :work_search_short_grams, if_exists: true
    drop_table :work_search_overflow_chunks, if_exists: true
    SEARCH_VECTOR_FIELDS.each do |field|
      remove_index :works, name: "index_works_#{field}", if_exists: true
      remove_column :works, field if postgresql? && column_exists?(:works, field)
    end
    %i[
      search_title search_title_display search_sort_title search_aliases search_aliases_raw search_headings search_headings_raw search_headings_bytes search_heading_offsets search_content
      search_source_bytes
      search_source_removed_ranges search_comment_projection_complete
      search_offsets search_overflow_mask search_short_gram_overflow_mask search_alias_version
      preview_warnings document_link_tokens derived_metadata_version presentation_card_preview
    ].each do |column|
      remove_column :works, column if column_exists?(:works, column)
    end
    # The workspace id type correction is intentionally retained on rollback;
    # narrowing a bigint foreign key can truncate valid workspace identifiers.
  end

  private

  def normalize_math_shortcut_workspace_id
    column = column_for(:math_shortcuts, :workspace_id)
    return unless column

    if column.type == :integer
      remove_foreign_key :math_shortcuts, :workspaces, if_exists: true
      change_column :math_shortcuts, :workspace_id, :bigint, null: false
    end
    add_foreign_key :math_shortcuts, :workspaces unless foreign_key_exists?(:math_shortcuts, :workspaces)
  end

  def create_search_indexes
    SEARCH_VECTOR_FIELDS.each do |field|
      ensure_raw_index(
        :works,
        field,
        "index_works_#{field}",
        "CREATE INDEX CONCURRENTLY index_works_#{field} ON works USING GIN (#{field})"
      )
    end
    SEARCH_FIELDS.each do |field|
      name = "index_works_#{field}_trgm"
      ensure_raw_index(
        :works,
        field,
        name,
        "CREATE INDEX CONCURRENTLY #{name} ON works USING GIN (#{field} gin_trgm_ops)"
      )
    end
  end

  def create_document_links
    unless table_exists?(:document_links)
      create_table :document_links do |t|
        t.bigint :source_work_id, null: false
        t.bigint :workspace_id, null: false
        t.text :target_token, null: false
        t.text :link_title, null: false
        t.bigint :start_offset, null: false
        t.bigint :end_offset, null: false
        t.string :target_token_digest, null: false, limit: 64
      end
    end
    unless foreign_key_exists?(:document_links, :works, column: :source_work_id)
      add_foreign_key :document_links, :works, column: :source_work_id, on_delete: :cascade
    end
    workspace_foreign_key = foreign_keys(:document_links).find { |key| key.to_table == "workspaces" }
    if workspace_foreign_key&.on_delete != :restrict
      remove_foreign_key :document_links, :workspaces if workspace_foreign_key
      add_foreign_key :document_links, :workspaces, on_delete: :restrict
    end
  end

  def create_derived_indexes
    ensure_index :document_links, :source_work_id, name: "index_document_links_on_source_work_id"
    ensure_index :document_links, [:source_work_id, :start_offset], name: "index_document_links_on_source_and_offset"
    ensure_index :document_links, [:workspace_id, :target_token_digest], name: "index_document_links_for_backlinks"
    ensure_index :works, [:workspace_id, :kind, :updated_at, :id], name: "index_works_for_library_order"
    ensure_index :works, [:workspace_id, :search_source_bytes], name: "index_works_for_search_source_size"
    ensure_index :works, [:workspace_id, :search_overflow_mask], name: "index_works_for_search_overflow"
    ensure_index :works, [:workspace_id, :search_short_gram_overflow_mask], name: "index_works_for_search_short_gram_overflow"
    ensure_index :work_search_short_grams, [:workspace_id, :gram, :field, :work_id], name: "index_work_search_short_grams_lookup"
    ensure_index :work_search_short_grams, :work_id, name: "index_work_search_short_grams_on_work_id"
    if postgresql?
      ensure_index :work_search_overflow_chunks,
        [:work_id, :lock_version, :field, :chunk_index],
        name: "index_work_search_overflow_chunks_lookup",
        unique: true
      ensure_index :work_search_overflow_chunks,
        [:work_id, :lock_version, :field, :start_byte],
        name: "index_work_search_overflow_chunks_by_offset"
    end
    create_search_indexes if postgresql?
  end

  def create_short_gram_table
    unless table_exists?(:work_search_short_grams)
      create_table :work_search_short_grams, id: false do |t|
        t.bigint :work_id, null: false
        t.bigint :workspace_id, null: false
        t.string :field, null: false
        t.text :gram, null: false
      end
    end
    unless foreign_key_exists?(:work_search_short_grams, :works, column: :work_id)
      add_foreign_key :work_search_short_grams, :works, column: :work_id, on_delete: :cascade
    end
    unless foreign_key_exists?(:work_search_short_grams, :workspaces, column: :workspace_id)
      add_foreign_key :work_search_short_grams, :workspaces, column: :workspace_id, on_delete: :cascade
    end
  end

  def create_search_overflow_chunks
    unless table_exists?(:work_search_overflow_chunks)
      create_table :work_search_overflow_chunks, id: false do |t|
        t.bigint :work_id, null: false
        t.integer :lock_version, null: false
        t.string :field, null: false
        t.integer :chunk_index, null: false
        t.bigint :start_byte, null: false
        t.text :chunk_text, null: false
        t.boolean :is_last, null: false
      end
    end
    unless foreign_key_exists?(:work_search_overflow_chunks, :works, column: :work_id)
      add_foreign_key :work_search_overflow_chunks, :works, column: :work_id, on_delete: :cascade
    end
  end

  def add_column_if_missing(table, column, type, **options)
    add_column(table, column, type, **options) unless column_exists?(table, column)
  end

  def ensure_index(table, columns, name:, unique: false)
    existing = connection.indexes(table).find { |index| index.columns == Array(columns).map(&:to_s) }
    return if existing && index_valid?(table, existing.name)

    drop_invalid_index(table, existing.name) if existing
    options = { name: name }
    options[:unique] = true if unique
    options[:algorithm] = :concurrently if postgresql?
    add_index(table, columns, **options)
  end

  def ensure_raw_index(table, columns, name, create_sql)
    existing = connection.indexes(table).find { |index| index.name == name }
    return if existing && index_valid?(table, name)

    drop_invalid_index(table, name) if existing
    execute create_sql
  end

  def index_valid?(table, name)
    return connection.indexes(table).any? { |index| index.name == name } unless postgresql?

    connection.select_value(<<~SQL.squish)
      SELECT indexes.indisvalid
      FROM pg_class AS index_classes
      JOIN pg_index AS indexes ON indexes.indexrelid = index_classes.oid
      JOIN pg_namespace AS namespaces ON namespaces.oid = index_classes.relnamespace
      WHERE index_classes.relname = #{connection.quote(name)}
        AND namespaces.nspname = current_schema()
    SQL
  end

  def drop_invalid_index(table, name)
    execute "DROP INDEX CONCURRENTLY IF EXISTS #{connection.quote_table_name(name)}" if postgresql?
    remove_index(table, name: name, if_exists: true) unless postgresql?
  end

  def backfill_derived_metadata
    # One Work at a time keeps the migration's source and renderer structures
    # bounded by the largest Markdown file. PostgreSQL takes a write barrier
    # before the first batch read so no writer can create an id behind the
    # cursor or mutate a row after its metadata was rebuilt.
    # Install the writer guard under the table lock. New Rails transactions
    # declare their writer version; legacy processes blocked on this lock are
    # rejected after it is released instead of committing stale projections.
    Work.transaction do
      if postgresql?
        execute "LOCK TABLE works, document_aliases, document_links IN SHARE ROW EXCLUSIVE MODE"
        execute File.read(File.expand_path("../derived_metadata_writer_guard.sql", __dir__))
        execute "SELECT set_config('elef.derived_metadata_writer', '1', true)"
      end

      # The same shared work-model result supplies search headings, previews,
      # short-gram postings, and backlink metadata.
      Work.unscoped.in_batches(of: 1) do |batch|
        id = batch.pick(:id)
        next unless id

        attempts = 0
        loop do
          saved = backfill_work_by_id(id)
          break if saved.nil?
          break if saved

          attempts += 1
          raise "Work #{id} kept changing during derived metadata backfill" if attempts >= 5
        end
      end
    end
  end

  def drop_derived_metadata_writer_guard
    return unless postgresql?

    execute "DROP TRIGGER IF EXISTS document_aliases_derived_metadata_writer_guard ON document_aliases"
    execute "DROP TRIGGER IF EXISTS works_derived_metadata_writer_guard ON works"
    execute "DROP FUNCTION IF EXISTS elef_require_derived_metadata_writer()"
  end

  def backfill_work_by_id(id)
    source_bytes = source_bytes_for(id)
    return if source_bytes.nil?

    if source_bytes > MAX_SEARCH_SOURCE_BYTES
      backfill_oversized_derived_metadata_for(id, source_bytes)
    else
      work = Work.unscoped.find_by(id: id)
      work && backfill_derived_metadata_for(work)
    end
  end

  # A pathological legacy Work can be larger than the search budget. Read a
  # bounded prefix for its reader metadata and aliases, then mark all body
  # postings unavailable. This keeps migration memory bounded without
  # changing the Markdown source or claiming that its search index is complete.
  def backfill_oversized_derived_metadata_for(id, source_bytes)
    work = bounded_metadata_projection(id)
    return false unless work

    defaults = style_defaults_for(work.workspace_id)
    metadata = Source::JavascriptRenderer.work_metadata(
      work.source.to_s,
      source_name: work.title.to_s,
      mode: work.kind.to_s,
      default_theme: defaults[:theme],
      default_typography: defaults[:typography],
      media_base_url: WorkAssets.asset_base_path(work)
    )
    stored_aliases = if work.kind == "document"
      portable_aliases = Source::Document.portable_document_link_metadata_from_chunks(
        DocumentLinks::SourceChunks.new(work.id)
      )[:aliases]
      (Array(portable_aliases).map { |name| name.to_s.strip } +
        DocumentAlias.where(work_id: work.id).order(:created_at, :id).pluck(:alias_name).map(&:to_s).map(&:strip))
        .reject(&:blank?).uniq
    else
      []
    end
    projected_values = Source::JavascriptRenderer.omit_markdown_comments_many([work.title.to_s] + stored_aliases)
    visible_title = projected_values.shift.to_s
    stored_aliases = projected_values.map { |value| value.to_s.strip }.reject(&:blank?).uniq
    aliases_value = work.kind == "document" ? visible_title : ""
    search_title, title_overflow = normalize_with_overflow(visible_title)
    search_aliases, aliases_overflow = normalize_with_overflow(aliases_value)
    search_updates = {
      search_title: search_title,
      search_title_display: visible_title,
      search_sort_title: WorkSearchText.lowercase_unicode(visible_title),
      search_aliases: search_aliases,
      search_aliases_raw: JSON.generate(stored_aliases),
      search_headings: "",
      search_headings_raw: "",
      search_heading_offsets: "[]",
      search_content: "",
      search_source_bytes: source_bytes,
      search_source_removed_ranges: "[]",
      search_comment_projection_complete: false,
      search_offsets: "[]",
      search_overflow_mask: (title_overflow ? 1 : 0) | (aliases_overflow ? 2 : 0) | 12
    }
    work.instance_variable_set(:@document_link_tokens_omitted, work.kind == "document")
    structure = metadata.fetch(:structure)
    preview = work.send(:build_presentation_card_preview, structure, metadata, false)
    write_derived_metadata(
      work,
      search_updates,
      Array(structure[:warnings]),
      [],
      preview,
      compare_source: false,
      skip_search_postings: true,
      skip_overflow_chunks: true
    )
  end

  def source_bytes_for(id)
    length = if postgresql?
      "octet_length(source)"
    else
      "length(CAST(source AS BLOB))"
    end
    value = connection.select_value("SELECT #{length} FROM works WHERE id = #{connection.quote(id)}")
    Integer(value) unless value.nil?
  end

  def bounded_metadata_projection(id)
    prefix = "substr(source, 1, #{OVERSIZED_METADATA_PREFIX_CHARS}) AS source"
    Work.unscoped
      .select(:id, :workspace_id, :kind, :title, :lock_version, :search_alias_version, Arel.sql(prefix))
      .find_by(id: id)
  end

  def backfill_derived_metadata_for(work)
    source_within_renderer_limit = work.source.to_s.bytesize <= Source::JavascriptRenderer::MAX_RENDER_BYTES
    renderer_source = source_within_renderer_limit ? work.source.to_s : work.send(:metadata_source_for, work.source.to_s)
    defaults = style_defaults_for(work.workspace_id)
    metadata = Source::JavascriptRenderer.work_metadata(
      renderer_source,
      source_name: work.title.to_s,
      mode: work.kind.to_s,
      default_theme: defaults[:theme],
      default_typography: defaults[:typography],
      media_base_url: WorkAssets.asset_base_path(work)
    )
    structure = metadata.fetch(:structure)
    projection_complete = if source_within_renderer_limit
      metadata[:searchCommentProjectionComplete] != false
    else
      !work.source.to_s.include?("<!--")
    end
    removed_ranges = projection_complete && source_within_renderer_limit ? Array(metadata[:searchSourceRemovedRanges]) : []
    raw_headings = if !projection_complete
      ""
    elsif source_within_renderer_limit
      metadata.fetch(:searchHeadings).to_s
    else
      WorkSearchText.search_headings(work.source.to_s)
    end
    portable_aliases = if !projection_complete
      []
    elsif source_within_renderer_limit
      Array(metadata.fetch(:searchAliases)).map { |name| name.to_s.strip }.reject(&:blank?)
    else
      Source::Document.portable_document_link_metadata(work.source.to_s)[:aliases]
    end
    stored_aliases = if work.kind == "document"
      (portable_aliases + DocumentAlias.where(work_id: work.id).order(:created_at, :id).pluck(:alias_name)).map(&:to_s).map(&:strip).reject(&:blank?).uniq
    else
      []
    end
    projected_values = Source::JavascriptRenderer.omit_markdown_comments_many([work.title.to_s] + stored_aliases)
    visible_title = projected_values.shift.to_s
    stored_aliases = projected_values.map { |value| value.to_s.strip }.reject(&:blank?).uniq
    search_source = projection_complete ? source_without_removed_ranges(work.source.to_s, removed_ranges) : ""
    search_title, title_overflow = normalize_with_overflow(visible_title)
    aliases_value = work.kind == "document" ? ([visible_title] + stored_aliases).join(" ") : ""
    search_aliases, aliases_overflow = normalize_with_overflow(aliases_value)
    search_headings, headings_overflow = normalize_with_overflow(raw_headings)
    search_content, content_overflow = normalize_with_overflow(search_source)
    search_updates = {
      search_title: search_title,
      search_title_display: visible_title,
      search_sort_title: WorkSearchText.lowercase_unicode(visible_title),
      search_aliases: search_aliases,
      search_aliases_raw: JSON.generate(stored_aliases),
      search_headings: search_headings,
      search_headings_raw: raw_headings,
      search_headings_bytes: raw_headings.to_s.bytesize,
      search_heading_offsets: headings_overflow ? "[]" : WorkSearchText.source_offsets(raw_headings),
      search_content: search_content,
      search_source_bytes: work.source.to_s.bytesize,
      search_source_removed_ranges: JSON.generate(removed_ranges),
      search_comment_projection_complete: projection_complete,
      search_offsets: content_overflow ? "[]" :
        (projection_complete ? WorkSearchText.source_offsets_with_removed_ranges(search_source, removed_ranges) : "[]"),
      search_overflow_mask: (title_overflow ? 1 : 0) | (aliases_overflow ? 2 : 0) |
        (headings_overflow ? 4 : 0) | (content_overflow ? 8 : 0)
    }
    link_tokens_omitted = work.kind == "document" &&
      (!source_within_renderer_limit || metadata[:documentLinkTokensOmitted] == true)
    tokens = if work.kind == "document" && !link_tokens_omitted
      DocumentLinks::Parser.from_renderer_tokens(work.source, metadata.fetch(:documentLinkTokens))
        .map { |token| { title: token.title, start: token.start, end: token.end } }
    else
      []
    end
    work.instance_variable_set(:@document_link_tokens_omitted, link_tokens_omitted)
    preview = work.send(:build_presentation_card_preview, structure, metadata, source_within_renderer_limit)
    write_derived_metadata(
      work,
      search_updates,
      Array(structure[:warnings]),
      tokens,
      preview,
      search_content_for_postings: search_source
    )
    rescue StandardError => error
      raise "Could not materialize search and preview metadata for Work #{work&.id || "unknown"}: #{error.class}: #{error.message}"
  end

  def source_without_removed_ranges(source, ranges)
    cursor = 0
    parts = []
    Array(ranges).each do |range|
      from = (range[:from] || range["from"]).to_i
      to = (range[:to] || range["to"]).to_i
      next if from < cursor || to <= from

      parts << source[cursor...from].to_s
      cursor = [to, source.length].min
    end
    parts << source[cursor..].to_s
    parts.join
  end

  def write_derived_metadata(work, search_updates, warnings, tokens, preview,
    compare_source: true, skip_search_postings: false, skip_overflow_chunks: false,
    search_content_for_postings: nil)
    Work.transaction do
      scope = Work.unscoped.where(
        id: work.id,
        title: work.title,
        kind: work.kind,
        workspace_id: work.workspace_id,
        lock_version: work.lock_version,
        search_alias_version: work.search_alias_version
      )
      scope = scope.where(source: work.source) if compare_source
      updated = scope.update_all(search_updates.merge(
        preview_warnings: JSON.generate(warnings),
        document_link_tokens: JSON.generate(tokens),
        presentation_card_preview: preview.is_a?(String) ? preview : JSON.generate(preview),
        derived_metadata_version: 1,
        lock_version: work.lock_version
      ))
      next false unless updated == 1

      if postgresql?
        unless skip_overflow_chunks
          WorkSearchOverflowChunk.replace_for_work!(
            work_id: work.id,
            lock_version: work.lock_version,
            overflow_mask: search_updates.fetch(:search_overflow_mask),
            source: work.source,
            headings: search_updates.fetch(:search_headings_raw)
          )
        else
          WorkSearchOverflowChunk.where(work_id: work.id).delete_all
        end
        vector_updates = SEARCH_FIELDS.map do |field|
          "#{field}_vector = #{WorkSearchText.postgres_tsvector_expression(field)}"
        end
        Work.unscoped.where(id: work.id).update_all(vector_updates.join(", "))
      end

      DocumentLink.where(source_work_id: work.id).delete_all
      if work.kind == "document"
        if preview_omits_link_tokens?(preview)
          links_complete = write_document_links_streaming(
            work.id,
            work.workspace_id,
            source: compare_source ? work.source : nil
          )
          unless links_complete
            warnings = Array(warnings) + [INCOMPLETE_LINK_INDEX_WARNING]
            Work.unscoped.where(id: work.id, lock_version: work.lock_version).update_all(
              preview_warnings: JSON.generate(warnings),
              lock_version: work.lock_version
            )
          end
        else
          write_document_links(work.id, work.workspace_id, tokens)
        end
      end
      WorkSearchShortGram.where(work_id: work.id).delete_all if postgresql?
      if postgresql?
        short_gram_overflow_mask = if skip_search_postings
          0
        else
          overflow_fields = search_updates.fetch(:search_overflow_mask).to_i
          full_overflow_fields = {}
          title_for_search = search_updates.fetch(:search_sort_title).to_s
          full_overflow_fields["search_title"] = title_for_search if (overflow_fields & 1).positive?
          if (overflow_fields & 2).positive?
            aliases = JSON.parse(search_updates.fetch(:search_aliases_raw).presence || "[]")
            full_overflow_fields["search_aliases"] = work.kind == "document" ? ([title_for_search] + Array(aliases)).join(" ") : ""
          end
          full_overflow_fields["search_headings"] = search_updates.fetch(:search_headings_raw).to_s if (overflow_fields & 4).positive?
          if (overflow_fields & 8).positive?
            full_overflow_fields["search_content"] = search_content_for_postings || work.source.to_s
          end
          WorkSearchShortGrams.insert_for_work!(
            work_id: work.id,
            workspace_id: work.workspace_id,
            fields: search_updates.slice(:search_title, :search_aliases, :search_headings, :search_content)
              .transform_keys(&:to_s),
            full_overflow_fields: full_overflow_fields
          )
        end
        Work.unscoped.where(id: work.id, lock_version: work.lock_version).update_all(
          search_short_gram_overflow_mask: short_gram_overflow_mask,
          lock_version: work.lock_version
        )
      end
      true
    end
  end

  def write_document_links(work_id, workspace_id, tokens)
    rows = tokens.filter_map do |token|
      link_title = token[:title].to_s
      target = DocumentLinks::Parser.target_token(link_title)
      next if target.empty?

      {
        source_work_id: work_id,
        workspace_id: workspace_id,
        target_token: target,
        link_title: link_title,
        start_offset: token[:start].to_i,
        end_offset: token[:end].to_i,
        target_token_digest: Digest::SHA256.hexdigest(target)
      }
    end
    DocumentLink.insert_all(rows) if rows.any?
  end

  def write_document_links_streaming(work_id, workspace_id, source: nil)
    return write_document_links_from_source(work_id, workspace_id, source) unless source.nil?

    rows = []
    batch_bytes = 0
    staging_limit_exceeded = false
    Tempfile.create("elef-document-links") do |staged_batches|
      staged_batches.binmode
      chunks = DocumentLinks::SourceChunks.new(work_id)
      complete = DocumentLinks::Parser.each_streaming_chunks(chunks) do |link|
        next if staging_limit_exceeded

        row = document_link_row(work_id, workspace_id, link)
        next unless row

        rows << row
        batch_bytes += row[:target_token].bytesize + row[:link_title].bytesize + 96
        if rows.length >= DOCUMENT_LINK_WRITE_BATCH_SIZE || batch_bytes >= DOCUMENT_LINK_WRITE_BATCH_BYTES
          staging_limit_exceeded = !stage_document_link_batch(rows, staged_batches)
          rows.clear
          batch_bytes = 0
        end
      end
      if rows.any? && !staging_limit_exceeded
        staging_limit_exceeded = !stage_document_link_batch(rows, staged_batches)
      end

      # Do not install a partial link index when its bounded staging budget is
      # exceeded. The caller records the incomplete-index warning in the same
      # transaction; the Markdown source remains authoritative.
      return false if staging_limit_exceeded

      # SourceChunks uses PostgreSQL COPY OUT on its connection. Defer every
      # insert until its enumerator has drained and COPY has closed. The total
      # staged file size is bounded by MAX_DOCUMENT_LINK_STAGING_BYTES.
      staged_batches.flush
      staged_batches.rewind
      until staged_batches.eof?
        batch = Marshal.load(staged_batches)
        DocumentLink.insert_all(batch)
      end
      complete
    end
  end

  def write_document_links_from_source(work_id, workspace_id, source)
    rows = []
    batch_bytes = 0
    chunks = DocumentLinks::SourceChunks.new(work_id, source: source)
    complete = DocumentLinks::Parser.each_streaming_chunks(chunks) do |link|
      row = document_link_row(work_id, workspace_id, link)
      next unless row

      rows << row
      batch_bytes += row[:target_token].bytesize + row[:link_title].bytesize + 96
      if rows.length >= DOCUMENT_LINK_WRITE_BATCH_SIZE || batch_bytes >= DOCUMENT_LINK_WRITE_BATCH_BYTES
        DocumentLink.insert_all(rows)
        rows.clear
        batch_bytes = 0
      end
    end
    DocumentLink.insert_all(rows) if rows.any?
    complete
  end

  def document_link_row(work_id, workspace_id, link)
    link_title = link.title.to_s
    target = DocumentLinks::Parser.target_token(link_title)
    return if target.empty?

    {
      source_work_id: work_id,
      workspace_id: workspace_id,
      target_token: target,
      link_title: link_title,
      start_offset: link.start,
      end_offset: link.end,
      target_token_digest: Digest::SHA256.hexdigest(target)
    }
  end

  def stage_document_link_batch(rows, staged_batches)
    serialized = Marshal.dump(rows)
    return false if staged_batches.pos + serialized.bytesize > MAX_DOCUMENT_LINK_STAGING_BYTES

    staged_batches.write(serialized)
    true
  end

  def preview_omits_link_tokens?(preview)
    payload = preview.is_a?(String) ? JSON.parse(preview) : preview
    payload.is_a?(Hash) && (payload["document_link_tokens_omitted"] || payload[:document_link_tokens_omitted])
  rescue JSON::ParserError, TypeError
    false
  end

  def style_defaults_for(workspace_id)
    @style_defaults_by_workspace ||= Workspace.unscoped.pluck(:id, :settings).to_h do |id, settings|
      parsed = settings.is_a?(Hash) ? settings : JSON.parse(settings.presence || "{}")
      [id, {
        theme: Workspace::THEMES.include?(parsed["theme"].to_s) ? parsed["theme"] : Workspace::DEFAULT_THEME,
        typography: Workspace::TYPOGRAPHIES.include?(parsed["typography"].to_s) ? parsed["typography"] : Workspace::DEFAULT_TYPOGRAPHY
      }]
    rescue JSON::ParserError, TypeError
      [id, { theme: Workspace::DEFAULT_THEME, typography: Workspace::DEFAULT_TYPOGRAPHY }]
    end
    @style_defaults_by_workspace.fetch(workspace_id) do
      { theme: Workspace::DEFAULT_THEME, typography: Workspace::DEFAULT_TYPOGRAPHY }
    end
  end

  def normalize(value)
    WorkSearchText.normalize(value)
  end

  def normalize_with_overflow(value)
    WorkSearchText.normalize_with_limit(value)
  end

  def postgresql?
    connection.adapter_name == "PostgreSQL"
  end

  def column_for(table, name)
    connection.columns(table).find { |column| column.name == name.to_s }
  end
end
