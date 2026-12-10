class WorkSearch
  DEFAULT_LIMIT = 12
  MAX_LIMIT = 30
  MAX_QUERY_CHARS = 2_048
  MAX_QUERY_CLAUSES = 16
  MAX_SEARCH_SOURCE_BYTES = 256 * 1024 * 1024
  SQLITE_SOURCE_CHUNK_BYTES = 8 * 1024 * 1024
  OVERFLOW_EXCERPT_LOOKAHEAD_BYTES = 8 * 1024
  PostgreSQLSearchCopyComplete = Class.new(StandardError)
  PostgreSQLSearchChunkCacheIncomplete = Class.new(StandardError)
  WORK_TYPES = {
    "document" => "document",
    "documents" => "document",
    "presentation" => "presentation",
    "presentations" => "presentation"
  }.freeze
  FIELD_WEIGHTS = { "search_title" => 120, "search_aliases" => 100, "search_headings" => 75, "search_content" => 40 }.freeze

  class BoundedSourceExcerpt
    attr_reader :text

    def initialize(start_character:, removed_ranges:, limit: 180)
      @source_character = start_character.to_i
      @removed_ranges = Array(removed_ranges)
      @range_index = 0
      @limit = limit
      @text = +""
      @character_count = 0
      @pending_space = false
      @has_more = false
      @pending_utf8 = +"".b
    end

    def append(chunk)
      input = @pending_utf8 + chunk.to_s.b
      complete_bytes = complete_utf8_prefix(input)
      complete = input.byteslice(0, complete_bytes).to_s.force_encoding(Encoding::UTF_8)
      complete.each_char do |character|
        source_character = @source_character
        @source_character += 1
        while (range = @removed_ranges[@range_index]) && range[1] <= source_character
          @range_index += 1
        end
        range = @removed_ranges[@range_index]
        next if range && range[0] <= source_character && source_character < range[1]

        if WorkSearchText.whitespace?(character)
          @pending_space = !@text.empty?
          next
        end

        if @pending_space
          if @character_count >= @limit
            @has_more = true
            return
          end
          @text << " "
          @character_count += 1
        end
        @pending_space = false
        if @character_count >= @limit
          @has_more = true
          return
        end
        @text << character
        @character_count += 1
      end
      @pending_utf8 = input.byteslice(complete_bytes..).to_s.b
    end

    def has_more?
      @has_more
    end

    private

    def complete_utf8_prefix(value)
      offset = 0
      while offset < value.bytesize
        first = value.getbyte(offset)
        width = if first < 0x80
          1
        elsif (first & 0xe0) == 0xc0
          2
        elsif (first & 0xf0) == 0xe0
          3
        else
          4
        end
        break if value.bytesize - offset < width

        offset += width
      end
      offset
    end
  end

  def self.call(query, workspace: Workspace.default, limit: DEFAULT_LIMIT, type: nil)
    new(query, workspace: workspace, limit: limit, type: type).call
  end

  def initialize(query, workspace:, limit:, type:)
    @query = query.to_s.strip
    @workspace = workspace
    @limit = [[limit.to_i, 1].max, MAX_LIMIT].min
    @work_type = WORK_TYPES[type.to_s.downcase]
  end

  def call
    return [] if @query.blank?
    return [] if @query.each_char.count > MAX_QUERY_CHARS

    clauses = query_clauses
    return [] if clauses.empty? || clauses.length > MAX_QUERY_CLAUSES

    candidates = Work.where(workspace_id: @workspace.id)
      .where(search_overflow_mask: 0)
    candidates = within_source_limit(candidates)
    candidates = candidates.where(kind: @work_type) if @work_type
    clauses.each do |clause|
      candidates = constrain_short_clause_candidates(candidates, clause)
      matches = FIELD_WEIGHTS.keys.map { |field| field_match(field, clause) }
      if postgresql?
        vector_matches = FIELD_WEIGHTS.keys.map do |field|
          "works.#{field}_vector @@ plainto_tsquery('simple', #{Work.connection.quote(clause)})"
        end
        matches.unshift(*vector_matches)
      end
      candidates = candidates.where("(#{matches.join(' OR ')})")
    end

    ranked_query = candidates.select(ranking_projection(clauses)).to_sql
    exact_clause_matches = clauses.each_index.map do |index|
      "search_ranked.clause_#{index}_matches = 1"
    end.join(" AND ")
    ranked_rows = Work.connection.select_all(<<~SQL).to_a
      SELECT *
      FROM (#{ranked_query}) AS search_ranked
      WHERE #{exact_clause_matches} AND search_ranked.score > 0
      ORDER BY search_ranked.score DESC, search_ranked.updated_at DESC,
        #{title_sort_order}
      LIMIT #{@limit}
    SQL
    ranked_rows.select! { |row| row.fetch("score").to_i.positive? }
    selected = ranked_rows

    works = Work.select(
      :id, :title, :kind, :updated_at, :search_title, :search_title_display, :search_aliases_raw, :search_sort_title,
      :lock_version, :search_alias_version
    )
      .where(id: selected.map { |row| row.fetch("id") })
      .includes(:document_aliases)
      .index_by { |work| work.id.to_s }
    selected.select! do |row|
      work = works[row.fetch("id").to_s]
      work && work.lock_version.to_i == row.fetch("lock_version").to_i &&
        work.search_alias_version.to_i == row.fetch("search_alias_version").to_i
    end
    contexts = indexed_contexts(selected)
    normal_results = selected.filter_map do |row|
      work = works[row.fetch("id").to_s]
      next unless work

      field = matched_field(row)
      {
        id: work.id,
        type: work.work_type,
        type_label: work.document? ? "Document" : "Presentation",
        title: work.title,
        url: work.document? ? Rails.application.routes.url_helpers.document_path(work) : Rails.application.routes.url_helpers.presentation_path(work),
        updated_at: work.updated_at.iso8601,
        score: row.fetch("score").to_i,
        _expected_lock_version: row.fetch("lock_version").to_i,
        _expected_search_alias_version: row.fetch("search_alias_version").to_i,
        _sort_updated_at: work.updated_at,
        _sort_title: work.search_sort_title,
        matched_in: { "search_aliases" => "alias", "search_headings" => "heading", "search_content" => "content" }.fetch(field, "title"),
        context: context_for_work(
          work,
          field,
          row.fetch("#{field}_context_position").to_i - 1,
          contexts[work.id.to_s]
        )
      }
    end
    results = normal_results + overflow_search_results(clauses)
    current_versions = Work.unscoped.where(id: results.map { |result| result[:id] }.uniq)
      .pluck(:id, :lock_version, :search_alias_version)
      .to_h { |id, lock_version, alias_version| [id, [lock_version.to_i, alias_version.to_i]] }
    results.select! do |result|
      current_versions[result[:id]] == [
        result[:_expected_lock_version],
        result[:_expected_search_alias_version]
      ]
    end
    sanitize_search_result_text!(results)
    results.sort! { |left, right| ranked_result_order(left, right) }
    results.first(@limit).each do |result|
      result.delete(:_expected_lock_version)
      result.delete(:_expected_search_alias_version)
      result.delete(:_sort_updated_at)
      result.delete(:_sort_title)
    end
  end

  private

  def sanitize_search_result_text!(results)
    results.each do |result|
      context = result[:context].to_s
      result[:context] = "" if context.include?("<!--") || context.include?("-->")
    end

    title_indexes = results.each_index.select do |index|
      title = results[index][:title].to_s
      title.include?("<!--") || title.include?("-->")
    end
    return if title_indexes.empty?

    titles = title_indexes.map { |index| results[index][:title].to_s }
    visible_titles = Source::JavascriptRenderer.omit_markdown_comments_many(titles)
    title_indexes.each_with_index do |result_index, title_index|
      result = results[result_index]
      visible_title = visible_titles[title_index].to_s.strip
      result[:title] = visible_title.presence || (result[:type] == "document" ? "Untitled document" : "Untitled presentation")
    end
  rescue StandardError
    title_indexes&.each do |result_index|
      result = results[result_index]
      result[:title] = result[:type] == "document" ? "Untitled document" : "Untitled presentation"
    end
  end

  def query_clauses
    characters = @query.each_char.to_a
    clauses = []
    index = 0
    while index < characters.length
      index += 1 while index < characters.length && WorkSearchText.whitespace?(characters[index])
      break if index >= characters.length

      phrase_end = if characters[index] == '"'
        characters[(index + 1)..].index('"')&.+(index + 1)
      end
      if phrase_end && phrase_end > index + 1
        raw_clause = characters[(index + 1)...phrase_end].join
        index = phrase_end + 1
      else
        start = index
        index += 1 while index < characters.length && !WorkSearchText.whitespace?(characters[index])
        raw_clause = characters[start...index].join
      end
      clause = WorkSearchText.normalize(raw_clause)
      clauses << clause if clause.present?
    end
    clauses
  end

  def overflow_search_results(clauses)
    scope = Work.where(workspace_id: @workspace.id).where.not(search_overflow_mask: 0)
    scope = within_source_limit(scope)
    scope = scope.where(kind: @work_type) if @work_type
    clauses.each do |clause|
      scope = constrain_overflow_clause_candidates(scope, clause)
    end
    scope = scope.select(
      :id, :title, :kind, :updated_at, :search_title_display, :search_aliases_raw, :search_sort_title,
      :lock_version, :search_alias_version, :search_overflow_mask, :search_title, :search_source_bytes, :search_headings_bytes,
      :search_source_removed_ranges, :search_comment_projection_complete,
    ).select(
      Arel.sql("CASE WHEN (search_overflow_mask & 2) = 0 THEN search_aliases ELSE '' END AS search_aliases"),
      Arel.sql("CASE WHEN (search_overflow_mask & 4) = 0 THEN search_headings ELSE '' END AS search_headings"),
      Arel.sql("CASE WHEN (search_overflow_mask & 8) = 0 THEN search_content ELSE '' END AS search_content")
    )
    results = []
    scope.find_each(batch_size: 50) do |work|
      aliases = if work.document?
        raw_aliases = JSON.parse(work[:search_aliases_raw].presence || "[]")
        ([work[:search_title_display].to_s] + Array(raw_aliases)).join(" ")
      else
        ""
      end
      raw_fields = {
        "search_title" => work[:search_title_display].to_s,
        "search_aliases" => aliases
      }
      indexed_fields = {
        "search_title" => work[:search_title].to_s,
        "search_aliases" => work[:search_aliases].to_s,
        "search_headings" => work[:search_headings].to_s,
        "search_content" => work[:search_content].to_s
      }
      source_removed_ranges = parse_source_removed_ranges(work[:search_source_removed_ranges])
      comment_projection_complete = work[:search_comment_projection_complete] == true && source_removed_ranges
      overflow_matches = Hash.new { |hash, clause| hash[clause] = {} }
      matches = Array.new(clauses.length)
      FIELD_WEIGHTS.each_key do |field|
        pending_indexes = matches.each_index.select { |index| matches[index].nil? }
        break if pending_indexes.empty?
        next if !comment_projection_complete && %w[search_content search_headings].include?(field)

        if overflow_field?(work.search_overflow_mask, field)
          pending_clauses = pending_indexes.map { |index| clauses[index] }
          positions_by_clause = if %w[search_content search_headings].include?(field)
            column = field == "search_content" ? "source" : "search_headings_raw"
            find_normalized_offsets_for_work_column(
              work.id,
              column,
              pending_clauses,
              expected_lock_version: work[:lock_version],
              removed_ranges: (field == "search_content" ? source_removed_ranges : [])
            )
          else
            WorkSearchText.find_normalized_offsets_for_clauses(raw_fields.fetch(field), pending_clauses)
          end
          pending_indexes.each do |index|
            clause = clauses[index]
            positions = positions_by_clause[clause]
            next unless positions

            matches[index] = field
            overflow_matches[clause][field] = positions
          end
        else
          pending_indexes.each do |index|
            matches[index] = field if indexed_fields.fetch(field).include?(clauses[index])
          end
        end
      end
      next if matches.any?(&:nil?)

      score = matches.sum { |field| FIELD_WEIGHTS.fetch(field) }
      field = matches.tally.max_by { |candidate, count| [count, FIELD_WEIGHTS.fetch(candidate)] }.first
      clause_index = matches.index(field)
      clause = clauses[clause_index]
      if overflow_field?(work.search_overflow_mask, field)
        offsets = overflow_matches.dig(clause, field)
        if %w[search_content search_headings].include?(field)
          column = field == "search_content" ? "source" : "search_headings_raw"
          context = context_for_overflow_column(
            work.id,
            column,
            offsets&.first,
            offsets&.at(2),
            offsets&.at(4),
            (column == "source" ? work[:search_source_bytes] : work[:search_headings_bytes]).to_i,
            expected_lock_version: work[:lock_version],
            removed_ranges: (column == "source" ? source_removed_ranges : [])
          )
        else
          context = context_for_overflow_text(raw_fields.fetch(field), offsets&.at(1))
        end
      elsif %w[search_content search_headings].include?(field)
        normalized_position = indexed_fields.fetch(field).index(clause).to_i
        context = context_for_indexed_overflow_candidate(
          work.id,
          field,
          normalized_position,
          expected_lock_version: work[:lock_version]
        )
      else
        raw_field = raw_fields.fetch(field)
        normalized_field = indexed_fields.fetch(field)
        normalized_position = normalized_field.index(clause).to_i
        context = context_for(raw_field, normalized_position)
      end
      result = {
        id: work.id,
        type: work.work_type,
        type_label: work.document? ? "Document" : "Presentation",
        title: work.title,
        url: work.document? ? Rails.application.routes.url_helpers.document_path(work) : Rails.application.routes.url_helpers.presentation_path(work),
        updated_at: work.updated_at.iso8601,
        score: score,
        _expected_lock_version: work[:lock_version].to_i,
        _expected_search_alias_version: work[:search_alias_version].to_i,
        _sort_updated_at: work.updated_at,
        _sort_title: work.search_sort_title,
        matched_in: { "search_aliases" => "alias", "search_headings" => "heading", "search_content" => "content" }.fetch(field, "title"),
        context: context
      }
      retain_top_result!(results, result)
    rescue JSON::ParserError, TypeError
      next
    end
    results
  end

  def within_source_limit(scope)
    scope.where("search_source_bytes <= ?", MAX_SEARCH_SOURCE_BYTES)
  end

  def retain_top_result!(results, result)
    results << result
    results.sort! { |left, right| ranked_result_order(left, right) }
    results.pop while results.length > @limit
  end

  def ranked_result_order(left, right)
    (right[:score] <=> left[:score]).nonzero? ||
      (right[:_sort_updated_at] <=> left[:_sort_updated_at]).nonzero? ||
      (left[:_sort_title].to_s.b <=> right[:_sort_title].to_s.b).nonzero? ||
      (right[:id].to_i <=> left[:id].to_i).nonzero? || 0
  end

  def overflow_field?(mask, field)
    bit = FIELD_WEIGHTS.keys.index(field)
    (mask.to_i & (1 << bit)).positive?
  end

  def find_normalized_offsets_for_work_column(work_id, column, clauses, expected_lock_version:, removed_ranges: [])
    return {} if clauses.empty?

    if postgresql?
      scanner = WorkSearchText::OverflowSearchScanner.new(clauses, removed_ranges: removed_ranges)
      outcome = feed_postgresql_search_source_to_scanner(
        scanner,
        work_id,
        column,
        expected_lock_version
      )
      if outcome == :cache_incomplete
        scanner = WorkSearchText::OverflowSearchScanner.new(clauses, removed_ranges: removed_ranges)
        feed_postgresql_source_fallback_to_scanner(
          scanner,
          work_id,
          column,
          expected_lock_version
        )
      end
      scanner.finish
    else
      scanner = WorkSearchText::OverflowSearchScanner.new(clauses, removed_ranges: removed_ranges)
      feed_sqlite_search_source_to_scanner(scanner, work_id, column, expected_lock_version)
      scanner.finish
    end
  end

  def feed_postgresql_search_source_to_scanner(
    scanner,
    work_id,
    column,
    expected_lock_version
  )
    connection = Work.connection
    raw_connection = connection.raw_connection
    decoder = PostgresqlBinaryCopySingleColumn.new
    bytes_scanned = 0
    early_stopped = false
    cache_incomplete = false
    expected_chunk_index = 0
    row_header = +"".b
    row_header_parsed = false
    current_row_last = false
    saw_last_chunk = false
    copy_sql = postgresql_search_source_copy_sql(work_id, column, expected_lock_version)

    begin
      # The savepoint contains PostgreSQL's query-cancel state when ruby-pg
      # stops COPY early; the outer Rails transaction remains usable.
      connection.transaction(requires_new: true) do
        raw_connection.copy_data(copy_sql) do
          while (chunk = raw_connection.get_copy_data)
            decoder.feed(
              chunk,
              on_row_start: lambda {
                raise PostgreSQLSearchChunkCacheIncomplete if saw_last_chunk

                row_header.clear
                row_header_parsed = false
                current_row_last = false
              },
              on_row_end: lambda {
                raise PostgreSQLSearchChunkCacheIncomplete unless row_header_parsed

                saw_last_chunk = current_row_last
                expected_chunk_index += 1
              }
            ) do |field_bytes|
              if row_header.bytesize < 8
                header_bytes = [8 - row_header.bytesize, field_bytes.bytesize].min
                row_header << field_bytes.byteslice(0, header_bytes)
                field_bytes = field_bytes.byteslice(header_bytes..).to_s.b
                if row_header.bytesize == 8
                  chunk_index, last_marker = row_header.unpack("N2")
                  unless chunk_index == expected_chunk_index && [0, 1].include?(last_marker)
                    raise PostgreSQLSearchChunkCacheIncomplete
                  end

                  row_header_parsed = true
                  current_row_last = last_marker == 1
                end
              end
              next if field_bytes.empty? || !row_header_parsed

              bytes_scanned += field_bytes.bytesize
              scanner.feed_bytes(field_bytes) unless scanner.complete?
              raise PostgreSQLSearchCopyComplete if scanner.complete?
            end
          end
        end
        decoder.finish
        raise PostgreSQLSearchChunkCacheIncomplete unless expected_chunk_index.positive? && saw_last_chunk
      end
    rescue PostgreSQLSearchCopyComplete
      # ruby-pg cancels COPY OUT and drains the protocol before re-raising.
      early_stopped = true
    rescue PostgreSQLSearchChunkCacheIncomplete
      # Missing, stale, or non-contiguous derived rows fall back to the
      # authoritative Work source below instead of producing a false negative.
      cache_incomplete = true
    end

    return :cache_incomplete if cache_incomplete
    return bytes_scanned if early_stopped

    bytes_scanned
  end

  def feed_postgresql_source_fallback_to_scanner(scanner, work_id, column, expected_lock_version)
    connection = Work.connection
    raw_connection = connection.raw_connection
    decoder = PostgresqlBinaryCopySingleColumn.new
    bytes_scanned = 0
    copy_sql = postgresql_search_source_fallback_copy_sql(work_id, column, expected_lock_version)

    begin
      connection.transaction(requires_new: true) do
        raw_connection.copy_data(copy_sql) do
          while (chunk = raw_connection.get_copy_data)
            decoder.feed(chunk) do |source_bytes|
              bytes_scanned += source_bytes.bytesize
              scanner.feed_bytes(source_bytes) unless scanner.complete?
              raise PostgreSQLSearchCopyComplete if scanner.complete?
            end
          end
        end
        decoder.finish
      end
    rescue PostgreSQLSearchCopyComplete
      # ruby-pg cancels COPY OUT and drains the protocol before re-raising.
    end

    bytes_scanned
  end

  def postgresql_search_source_copy_sql(work_id, column, expected_lock_version)
    connection = Work.connection
    field = postgresql_overflow_chunk_field(column)
    table = connection.quote_table_name(WorkSearchOverflowChunk.table_name)

    <<~SQL.squish
      COPY (
        SELECT int4send(chunk_index) || int4send(CASE WHEN is_last THEN 1 ELSE 0 END) ||
          convert_to(chunk_text, 'UTF8') AS payload
        FROM #{table}
        WHERE work_id = #{connection.quote(work_id)}
          AND lock_version = #{connection.quote(expected_lock_version)}
          AND field = #{connection.quote(field)}
        ORDER BY chunk_index
      ) TO STDOUT WITH (FORMAT binary)
    SQL
  end

  def postgresql_search_source_fallback_copy_sql(work_id, column, expected_lock_version)
    connection = Work.connection
    table = connection.quote_table_name(Work.table_name)
    raise ArgumentError, "unsupported overflow search column: #{column}" unless %w[source search_headings_raw].include?(column)

    column_name = connection.quote_column_name(column)
    id_column = connection.quote_column_name(Work.primary_key)
    version_column = connection.quote_column_name("lock_version")
    chunk_bytes = WorkSearchOverflowChunk::CHUNK_BYTES

    <<~SQL.squish
      COPY (
        WITH RECURSIVE source_value(value) AS MATERIALIZED (
          SELECT convert_to(#{column_name}, 'UTF8')
          FROM #{table}
          WHERE #{id_column} = #{connection.quote(work_id)}
            AND #{version_column} = #{connection.quote(expected_lock_version)}
        ), chunks(start, piece) AS (
          SELECT 0, substring(source_value.value FROM 1 FOR #{chunk_bytes})
          FROM source_value
          WHERE octet_length(source_value.value) > 0
          UNION ALL
          SELECT chunks.start + #{chunk_bytes},
            substring(source_value.value FROM chunks.start + #{chunk_bytes + 1} FOR #{chunk_bytes})
          FROM chunks CROSS JOIN source_value
          WHERE chunks.start + #{chunk_bytes} < octet_length(source_value.value)
        )
        SELECT piece FROM chunks
      ) TO STDOUT WITH (FORMAT binary)
    SQL
  end

  def postgresql_overflow_chunk_field(column)
    case column
    when "source" then "content"
    when "search_headings_raw" then "headings"
    else raise ArgumentError, "unsupported overflow search column: #{column}"
    end
  end

  def feed_sqlite_search_source_to_scanner(
    scanner,
    work_id,
    column,
    expected_lock_version,
    chunk_bytes: SQLITE_SOURCE_CHUNK_BYTES
  )
    chunks_read = 0
    each_sqlite_search_source_chunk(
      work_id,
      column,
      expected_lock_version,
      chunk_bytes: chunk_bytes
    ) do |chunk|
      chunks_read += 1
      scanner.feed_bytes(chunk)
      :stop if scanner.complete?
    end
    chunks_read
  end

  def each_sqlite_search_source_chunk(
    work_id,
    column,
    expected_lock_version,
    chunk_bytes: SQLITE_SOURCE_CHUNK_BYTES,
    start_byte: 0
  )
    sql = sqlite_search_source_chunks_sql(
      work_id,
      column,
      expected_lock_version,
      chunk_bytes: chunk_bytes,
      start_byte: start_byte
    )
    result = Work.connection.raw_connection.prepare(sql).execute
    result.each do |row|
      chunk = row.is_a?(Hash) ? row.fetch("piece") : row.first
      break if yield(chunk.to_s.b) == :stop
    end
  ensure
    result&.close
  end

  def sqlite_search_source_chunks_sql(
    work_id,
    column,
    expected_lock_version,
    chunk_bytes: SQLITE_SOURCE_CHUNK_BYTES,
    start_byte: 0
  )
    connection = Work.connection
    table = connection.quote_table_name(Work.table_name)
    column_name = connection.quote_column_name(column)
    id_column = connection.quote_column_name(Work.primary_key)
    version_column = connection.quote_column_name("lock_version")
    source_chunk_bytes = chunk_bytes
    raise ArgumentError, "SQLite source chunk size must be positive" unless source_chunk_bytes.positive?
    source_start_byte = Integer(start_byte)
    raise ArgumentError, "SQLite source start byte must be nonnegative" if source_start_byte.negative?
    # Keep SQLite's one-row source lookup inline while the recursive CTE yields
    # 8 MiB BLOB pieces. MATERIALIZED would copy every overflow candidate to
    # temporary storage before Ruby can stop after an early match.
    <<~SQL.squish
      WITH RECURSIVE source_value(value) AS NOT MATERIALIZED (
        SELECT #{column_name}
        FROM #{table}
        WHERE #{id_column} = #{connection.quote(work_id)}
          AND #{version_column} = #{connection.quote(expected_lock_version)}
      ), chunks(start, piece) AS (
        SELECT #{source_start_byte}, substr(CAST(value AS BLOB), #{source_start_byte + 1}, #{source_chunk_bytes})
        FROM source_value
        WHERE length(CAST(value AS BLOB)) > #{source_start_byte}
        UNION ALL
        SELECT chunks.start + #{source_chunk_bytes},
          substr(CAST(source_value.value AS BLOB), chunks.start + #{source_chunk_bytes + 1}, #{source_chunk_bytes})
        FROM chunks CROSS JOIN source_value
        WHERE chunks.start + #{source_chunk_bytes} < length(CAST(source_value.value AS BLOB))
      )
      SELECT piece FROM chunks
    SQL
  end

  def context_for_overflow_column(work_id, column, start_byte, start_character, end_byte, total_bytes, expected_lock_version:, removed_ranges: [])
    return "" unless start_byte && start_character && end_byte && end_byte >= start_byte

    excerpt_end_byte = [end_byte + OVERFLOW_EXCERPT_LOOKAHEAD_BYTES, total_bytes].min
    if postgresql?
      chunk_context = context_for_postgresql_overflow_chunk(
        work_id,
        column,
        start_byte,
        start_character,
        excerpt_end_byte,
        removed_ranges,
        expected_lock_version: expected_lock_version,
        total_bytes: total_bytes
      )
      return chunk_context if chunk_context

      excerpt = BoundedSourceExcerpt.new(start_character: start_character, removed_ranges: removed_ranges)
      each_postgresql_source_excerpt_chunk(
        work_id,
        column,
        start_byte,
        excerpt_end_byte,
        expected_lock_version: expected_lock_version
      ) do |chunk|
        excerpt.append(chunk)
        raise PostgreSQLSearchCopyComplete if excerpt.has_more?
      end
      return format_overflow_excerpt(excerpt, start_byte, excerpt_end_byte, total_bytes)
    end

    excerpt = BoundedSourceExcerpt.new(start_character: start_character, removed_ranges: removed_ranges)
    cursor_byte = start_byte
    each_sqlite_search_source_chunk(
      work_id,
      column,
      expected_lock_version,
      chunk_bytes: 64 * 1024,
      start_byte: start_byte
    ) do |chunk|
      remaining_match_bytes = excerpt_end_byte - cursor_byte
      break if remaining_match_bytes <= 0

      excerpt.append(chunk.byteslice(0, [remaining_match_bytes, chunk.bytesize].min))
      cursor_byte += chunk.bytesize
      break if excerpt.has_more? || cursor_byte >= excerpt_end_byte
    end
    format_overflow_excerpt(excerpt, start_byte, excerpt_end_byte, total_bytes)
  end

  def context_for_postgresql_overflow_chunk(work_id, column, start_byte, start_character, end_byte, removed_ranges, expected_lock_version:, total_bytes:)
    return unless start_byte

    field = postgresql_overflow_chunk_field(column)
    scope = WorkSearchOverflowChunk.where(
      work_id: work_id,
      lock_version: expected_lock_version,
      field: field
    )
    starting_chunk = scope.where("start_byte <= ?", start_byte)
      .order(start_byte: :desc)
      .pick(:chunk_index, :start_byte, Arel.sql("octet_length(chunk_text)"))
    return unless starting_chunk

    chunk_index, chunk_start_byte, chunk_bytes = starting_chunk
    return if start_byte - chunk_start_byte >= chunk_bytes

    excerpt = BoundedSourceExcerpt.new(start_character: start_character, removed_ranges: removed_ranges)
    expected_byte = chunk_start_byte
    expected_index = chunk_index
    cursor_byte = start_byte
    loop do
      chunks = scope.where("chunk_index >= ?", expected_index)
        .order(:chunk_index)
        .limit(8)
        .pluck(:chunk_index, :start_byte, :chunk_text)
      return unless chunks.any?

      chunks.each do |row_index, row_start_byte, chunk_text|
        return unless row_index == expected_index && row_start_byte == expected_byte

        segment_start = [cursor_byte - row_start_byte, 0].max
        bytes_until_match_end = end_byte - [cursor_byte, row_start_byte].max
        if bytes_until_match_end.positive? && segment_start < chunk_text.bytesize
          segment = chunk_text.byteslice(segment_start, [bytes_until_match_end, chunk_text.bytesize - segment_start].min)
          excerpt.append(segment)
          cursor_byte += segment.bytesize
        end
        expected_byte = row_start_byte + chunk_text.bytesize
        expected_index += 1
        return format_overflow_excerpt(
          excerpt,
          start_byte,
          end_byte,
          total_bytes
        ) if excerpt.has_more? || cursor_byte >= end_byte
      end
    end
  end

  def each_postgresql_source_excerpt_chunk(work_id, column, start_byte, end_byte, expected_lock_version:)
    connection = Work.connection
    raw_connection = connection.raw_connection
    decoder = PostgresqlBinaryCopySingleColumn.new
    copy_sql = postgresql_source_excerpt_copy_sql(work_id, column, start_byte, end_byte, expected_lock_version)
    connection.transaction(requires_new: true) do
      raw_connection.copy_data(copy_sql) do
        while (chunk = raw_connection.get_copy_data)
          decoder.feed(chunk) { |bytes| yield bytes }
        end
      end
      decoder.finish
    end
  rescue PostgreSQLSearchCopyComplete
    # ruby-pg cancels COPY OUT and drains the connection before re-raising.
  end

  def postgresql_source_excerpt_copy_sql(work_id, column, start_byte, end_byte, expected_lock_version)
    connection = Work.connection
    table = connection.quote_table_name(Work.table_name)
    column_name = connection.quote_column_name(column)
    id_column = connection.quote_column_name(Work.primary_key)
    version_column = connection.quote_column_name("lock_version")
    chunk_bytes = WorkSearchOverflowChunk::CHUNK_BYTES
    <<~SQL.squish
      COPY (
        WITH RECURSIVE source_value(value) AS MATERIALIZED (
          SELECT convert_to(#{column_name}, 'UTF8') FROM #{table}
          WHERE #{id_column} = #{connection.quote(work_id)}
            AND #{version_column} = #{connection.quote(expected_lock_version)}
        ), chunks(start, piece) AS (
          SELECT #{start_byte}, substring(
            source_value.value FROM #{start_byte + 1} FOR LEAST(#{chunk_bytes}, #{end_byte - start_byte})
          )
          FROM source_value
          WHERE #{start_byte} < #{end_byte}
          UNION ALL
          SELECT chunks.start + #{chunk_bytes},
            substring(
              source_value.value FROM chunks.start + #{chunk_bytes + 1} FOR LEAST(#{chunk_bytes}, #{end_byte} - chunks.start - #{chunk_bytes})
            )
          FROM chunks CROSS JOIN source_value
          WHERE chunks.start + #{chunk_bytes} < #{end_byte}
        )
        SELECT piece FROM chunks
      ) TO STDOUT WITH (FORMAT binary)
    SQL
  end

  def format_overflow_excerpt(excerpt, start_byte, end_byte, total_bytes)
    prefix = start_byte.positive? ? "…" : ""
    suffix = excerpt.has_more? || end_byte < total_bytes ? "…" : ""
    "#{prefix}#{excerpt.text}#{suffix}"
  end

  def context_for_overflow_text(text, start_byte)
    return "" unless start_byte

    start_byte -= 1 while start_byte.positive? && (text.getbyte(start_byte) & 0xc0) == 0x80
    snippet_source = text.byteslice(start_byte, 2048).to_s
    snippet_source = snippet_source.dup.force_encoding(Encoding::UTF_8).scrub
    snippet, has_more = collapse_context(snippet_source, 0, 180)
    "#{start_byte.positive? ? '…' : ''}#{snippet}#{has_more || start_byte + snippet_source.bytesize < text.bytesize ? '…' : ''}"
  end

  def context_for_work(work, field, normalized_position, indexed_context)
    text = case field
    when "search_title"
      work[:search_title_display].to_s
    when "search_aliases"
      aliases = begin
        JSON.parse(work[:search_aliases_raw].presence || "[]")
      rescue JSON::ParserError, TypeError
        []
      end
      Array(aliases).join(" ")
    else
      if %w[search_content search_headings].include?(field)
        return indexed_context ? context_for_source_slice(indexed_context, normalized_position) : ""
      end

      ""
    end
    context_for(text, normalized_position)
  end

  # Excerpts load bounded slices from the authoritative Markdown source or
  # materialized raw heading text. Sparse offsets map normalized hit positions
  # back to the original spelling without loading the complete source.
  def indexed_contexts(rows)
    requests = rows.filter_map do |row|
      field = matched_field(row)
      next unless %w[search_content search_headings].include?(field)

      id = row.fetch("id")
      lock_version = row.fetch("lock_version").to_i
      position = row.fetch("#{field}_context_position").to_i - 1
      target = [position - 70, 0].max
      if field == "search_content"
        [id, lock_version, field, position, target]
      else
        [id, lock_version, field, position, target]
      end
    end
    return {} if requests.empty?

    content_requests = requests.select { |_id, _version, field, _position, _target| field == "search_content" }
    content_ids = content_requests.map(&:first).uniq
    offsets_by_id = if content_ids.empty?
      {}
    else
      version_scope(content_requests).pluck(:id, :lock_version, :search_offsets, :search_source_removed_ranges)
        .to_h { |id, version, offsets, ranges| [[id, version.to_i], [offsets, ranges]] }
    end
    heading_requests = requests.select { |_id, _version, field, _position, _target| field == "search_headings" }
    heading_ids = heading_requests.map(&:first).uniq
    heading_offsets_by_id = if heading_ids.empty?
      {}
    else
      version_scope(heading_requests).pluck(:id, :lock_version, :search_heading_offsets)
        .to_h { |id, version, offsets| [[id, version.to_i], offsets] }
    end

    prepared = requests.filter_map do |id, lock_version, field, position, target|
      stored = field == "search_content" ? offsets_by_id[[id, lock_version]] : heading_offsets_by_id[[id, lock_version]]
      offsets = field == "search_content" ? stored&.first : stored
      next unless offsets
      removed_ranges = if field == "search_content"
        parse_source_removed_ranges(stored&.last)
      else
        []
      end
      next if removed_ranges.nil?

      # Anchor the bounded source read at the match. A match can normalize
      # close to the start of the field even when a long whitespace run puts
      # its source bytes far away from the earlier context checkpoint.
      checkpoint = parse_source_offsets(offsets).reverse.find { |_source, normalized, _pending| normalized <= position }
      source_offset, normalized_base, pending_space = checkpoint || [0, 0, false]
      [id, lock_version, field, position, source_offset, normalized_base, pending_space, removed_ranges]
    end
    branches = prepared.map do |id, lock_version, field, _position, source_offset, _normalized_base, _pending_space, _removed_ranges|
      column = field == "search_content" ? "works.source" : "works.search_headings_raw"
      from = source_offset + 1
      length = WorkSearchText::SOURCE_OFFSET_STRIDE + 181
      "WHEN #{Work.connection.quote(id)} THEN CASE WHEN works.lock_version = #{Work.connection.quote(lock_version)} " \
        "THEN substr(#{column}, #{from}, #{length}) ELSE '' END"
    end
    return {} if prepared.empty?

    expression = "CASE works.id #{branches.join(' ')} ELSE '' END"
    snippets = Work.unscoped.where(id: prepared.map(&:first).uniq)
      .pluck(:id, Arel.sql(expression)).to_h

    prepared.each_with_object({}) do |(id, _lock_version, field, _position, source_offset, normalized_base, pending_space, removed_ranges), result|
      value = snippets[id].to_s
      next if value.empty?
      value = remove_source_ranges_from_excerpt(value, source_offset, removed_ranges) if field == "search_content"

      result[id.to_s] = {
        text: value,
        source_base: source_offset,
        normalized_base: normalized_base,
        pending_space: pending_space
      }
    end
  end

  def version_scope(requests)
    predicates = requests.map do |id, lock_version, _field, _position, _target|
      "(id = #{Work.connection.quote(id)} AND lock_version = #{Work.connection.quote(lock_version)})"
    end
    Work.unscoped.where(predicates.map { |predicate| "#{predicate}" }.join(" OR "))
  end

  def parse_source_offsets(value)
    JSON.parse(value.to_s).filter_map do |entry|
      next unless entry.is_a?(Array) && entry.length >= 2

      [entry[0].to_i, entry[1].to_i, entry[2] == true]
    end
  rescue JSON::ParserError, TypeError
    []
  end

  def parse_source_removed_ranges(value)
    ranges = JSON.parse(value.to_s.presence || "[]")
    return nil unless ranges.is_a?(Array)

    parsed = ranges.map do |range|
      return nil unless range.is_a?(Hash)

      from = range["from"]
      to = range["to"]
      return nil unless from.is_a?(Integer) && to.is_a?(Integer) && from >= 0 && to > from

      [from, to]
    end
    previous_end = 0
    parsed.each do |from, to|
      return nil if from < previous_end

      previous_end = to
    end
    parsed
  rescue JSON::ParserError, TypeError
    nil
  end

  def remove_source_ranges_from_excerpt(text, source_start_character, ranges)
    return text.to_s if Array(ranges).empty?
    return "" unless source_start_character

    source_start_character = source_start_character.to_i
    range_index = 0
    output = +""
    text.to_s.each_char.with_index do |character, relative_offset|
      absolute_offset = source_start_character + relative_offset
      while (range = ranges[range_index]) && range[1] <= absolute_offset
        range_index += 1
      end
      range = ranges[range_index]
      hidden = range && range[0] <= absolute_offset && absolute_offset < range[1]
      output << character unless hidden
    end
    output
  end

  def context_for_source_slice(indexed_context, normalized_position)
    text = indexed_context.fetch(:text).to_s
    target = [normalized_position.to_i - 70, 0].max
    start_byte = source_byte_offset_for_normalized_character(
      text,
      target,
      initial_count: indexed_context.fetch(:normalized_base),
      initial_pending_space: indexed_context.fetch(:pending_space)
    )
    snippet, has_more = collapse_context(text, start_byte, 180)
    prefix = target.positive? || indexed_context.fetch(:source_base).positive?
    "#{prefix ? '…' : ''}#{snippet}#{has_more ? '…' : ''}"
  end

  def context_for_indexed_overflow_candidate(work_id, field, normalized_position, expected_lock_version:)
    row = { "id" => work_id }
    row["lock_version"] = expected_lock_version
    FIELD_WEIGHTS.each_key do |candidate|
      row["#{candidate}_matches"] = candidate == field ? 1 : 0
      row["#{candidate}_context_position"] = candidate == field ? normalized_position + 1 : 0
    end
    row["lock_version"] = expected_lock_version
    indexed_context = indexed_contexts([row])[work_id.to_s]
    indexed_context ? context_for_source_slice(indexed_context, normalized_position) : ""
  end

  def ranking_projection(clauses)
    score = clauses.map do |clause|
      cases = FIELD_WEIGHTS.map do |field, weight|
        "WHEN #{assigned_field_match(field, clause)} THEN #{weight}"
      end
      "(CASE #{cases.join(' ')} ELSE 0 END)"
    end.join(" + ")
    counts = FIELD_WEIGHTS.keys.map do |field|
      cases = clauses.map { |clause| "CASE WHEN #{assigned_field_match(field, clause)} THEN 1 ELSE 0 END" }
      "(#{cases.join(' + ')}) AS #{field}_matches"
    end
    exact_clauses = clauses.each_with_index.map do |clause, index|
      matches = FIELD_WEIGHTS.keys.map { |field| field_match(field, clause) }
      "(CASE WHEN #{matches.join(' OR ')} THEN 1 ELSE 0 END) AS clause_#{index}_matches"
    end
    context_positions = FIELD_WEIGHTS.keys.map do |field|
      cases = clauses.map do |clause|
        "WHEN #{assigned_field_match(field, clause)} THEN #{position_expression(field, clause)}"
      end
      "(CASE #{cases.join(' ')} ELSE 0 END) AS #{field}_context_position"
    end
    [
      "works.id", "works.title", "works.search_sort_title", "works.updated_at",
      "works.lock_version", "works.search_alias_version", "(#{score}) AS score",
      *counts, *exact_clauses, *context_positions
    ].join(", ")
  end

  def assigned_field_match(field, clause)
    preceding_fields = FIELD_WEIGHTS.keys.take_while { |candidate| candidate != field }
    match = field_match(field, clause)
    return match if preceding_fields.empty?

    "(#{match} AND NOT (#{preceding_fields.map { |candidate| field_match(candidate, clause) }.join(' OR ')}))"
  end

  def field_match(field, clause)
    pattern = Work.connection.quote(like_pattern(clause))
    match = "works.#{field} LIKE #{pattern} ESCAPE #{Work.connection.quote('\\')}"
    if %w[search_headings search_content].include?(field) && Work.column_names.include?("search_comment_projection_complete")
      "(works.search_comment_projection_complete = TRUE AND #{match})"
    else
      match
    end
  end

  def constrain_short_clause_candidates(scope, clause)
    return scope unless postgresql? && clause.length <= 2
    return scope unless Work.column_names.include?("search_short_gram_overflow_mask") &&
      Work.connection.data_source_exists?("work_search_short_grams")

    scope.where(<<~SQL.squish, clause)
      (works.id IN (
        SELECT short_grams.work_id
        FROM work_search_short_grams AS short_grams
        WHERE short_grams.workspace_id = works.workspace_id
          AND short_grams.gram = ?
      ) OR works.search_short_gram_overflow_mask <> 0)
    SQL
  end

  def constrain_overflow_clause_candidates(scope, clause)
    return scope unless postgresql? && Work.column_names.include?("search_short_gram_overflow_mask") &&
      Work.connection.data_source_exists?("work_search_short_grams")

    grams = WorkSearchShortGrams.candidate_grams(clause)
    return scope if grams.empty?

    placeholders = Array.new(grams.length, "?").join(", ")
    scope.where(<<~SQL.squish, *grams, grams.length)
      (works.id IN (
        SELECT short_grams.work_id
        FROM work_search_short_grams AS short_grams
        WHERE short_grams.workspace_id = works.workspace_id
          AND short_grams.gram IN (#{placeholders})
        GROUP BY short_grams.work_id, short_grams.field
        HAVING COUNT(DISTINCT short_grams.gram) = ?
      ) OR works.search_short_gram_overflow_mask <> 0)
    SQL
  end

  def position_expression(field, clause)
    function = postgresql? ? "strpos" : "instr"
    "#{function}(works.#{field}, #{Work.connection.quote(clause)})"
  end

  def like_pattern(clause)
    escaped = clause.gsub(/[\\%_]/) { |character| "\\#{character}" }
    "%#{escaped}%"
  end

  def matched_field(row)
    FIELD_WEIGHTS.keys.max_by do |field|
      [row.fetch("#{field}_matches").to_i, FIELD_WEIGHTS.fetch(field)]
    end
  end

  def postgresql?
    Work.connection.adapter_name == "PostgreSQL"
  end

  def title_sort_order
    collation = postgresql? ? '"C"' : "BINARY"
    "search_ranked.search_sort_title COLLATE #{collation} ASC, search_ranked.id DESC"
  end

  def context_for(text, normalized_position)
    target = [normalized_position.to_i - 70, 0].max
    start_byte = source_byte_offset_for_normalized_character(text, target)
    snippet, has_more = collapse_context(text, start_byte, 180)
    prefix = target.positive? ? "…" : ""
    suffix = has_more ? "…" : ""
    "#{prefix}#{snippet}#{suffix}"
  end

  def source_byte_offset_for_normalized_character(text, target, initial_count: 0, initial_pending_space: false)
    normalized_count = initial_count
    pending_space = initial_pending_space
    byte_offset = 0
    text.each_char do |character|
      if WorkSearchText.whitespace?(character)
        pending_space = true if normalized_count.positive?
        byte_offset += character.bytesize
        next
      end

      if pending_space
        return byte_offset if normalized_count >= target

        normalized_count += 1
        pending_space = false
      end
      expanded = WorkSearchText.normalize(character).length
      return byte_offset if normalized_count + expanded > target

      normalized_count += expanded
      byte_offset += character.bytesize
    end
    text.bytesize
  end

  def collapse_context(text, start_byte, limit)
    tail = text.byteslice(start_byte..).to_s
    excerpt = +""
    count = 0
    pending_space = false
    has_more = false
    consumed_bytes = 0
    tail.each_char do |character|
      if WorkSearchText.whitespace?(character)
        pending_space = !excerpt.empty?
        consumed_bytes += character.bytesize
        next
      end

      if pending_space
        if count >= limit
          has_more = true
          break
        end
        excerpt << " "
        count += 1
      end
      pending_space = false
      if count >= limit
        has_more = true
        break
      end
      excerpt << character
      count += 1
      consumed_bytes += character.bytesize
      if count >= limit
        has_more = tail.byteslice(consumed_bytes..).to_s.each_char.any? do |rest|
          !WorkSearchText.whitespace?(rest)
        end
        break
      end
    end
    [excerpt, has_more]
  end
end
