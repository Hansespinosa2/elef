class WorkSearch
  DEFAULT_LIMIT = 12
  MAX_LIMIT = 30
  MAX_WORK_SEARCH_BATCH_COUNT = 64
  MAX_SOURCE_PROJECTION_BATCH_COUNT = 32
  MAX_SOURCE_SCAN_CHARACTERS = 4 * 1024 * 1024
  WORK_TYPES = {
    "document" => "document",
    "documents" => "document",
    "presentation" => "presentation",
    "presentations" => "presentation"
  }.freeze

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

    clauses = query_clauses
    return [] if clauses.empty?

    candidates = Work.where(workspace: @workspace)
    candidates = candidates.where(kind: @work_type) if @work_type
    candidates = candidates.select(:id, :workspace_id, :kind, :title, :updated_at)
    best = []
    add_result = lambda do |work, title, alias_contexts, source, source_matches = nil|
      score, matched_in, context = score_work(work, clauses, title, alias_contexts, source, source_matches)
      next if score.zero?

      result = {
        id: work.id,
        type: work.work_type,
        type_label: work.document? ? "Document" : "Presentation",
        title: title.presence || work.default_title,
        url: work.document? ? Rails.application.routes.url_helpers.document_path(work) : Rails.application.routes.url_helpers.presentation_path(work),
        updated_at: work.updated_at.iso8601,
        score: score,
        matched_in: matched_in,
        context: context
      }
      best << [score, work.updated_at.to_f, title.to_s.downcase, result]
      if best.length > @limit * 2
        best = sort_results(best).first(@limit)
      end
    end

    candidates.find_in_batches(batch_size: MAX_WORK_SEARCH_BATCH_COUNT) do |works|
      entries = searchable_entries(works, clauses.length)
      project_aliases(entries, clauses)

      pending_sources = entries.values.select do |entry|
        clauses.each_with_index.any? do |clause, index|
          !entry[:normalized_title].include?(clause) && !entry[:alias_contexts][index]
        end
      end
      (entries.values - pending_sources).each do |entry|
        add_result.call(entry[:work], entry[:title], entry[:alias_contexts], "")
      end
      project_sources(pending_sources, clauses, add_result)
    end

    sort_results(best).first(@limit).map(&:last)
  end

  private

  def query_clauses
    @query.scan(/"([^"]+)"|(\S+)/).filter_map do |phrase, word|
      clause = normalize(phrase.presence || word)
      clause.presence
    end
  end

  def sort_results(results)
    results.sort_by do |score, updated_at, sort_title, result|
      [-score, -updated_at, sort_title, -result[:id].to_i]
    end
  end

  def sqlite_adapter?
    ActiveRecord::Base.connection.adapter_name == "SQLite"
  end

  def octet_length_sql(column)
    sqlite_adapter? ? "length(CAST(#{column} AS BLOB))" : "octet_length(#{column})"
  end

  def character_length_sql(column)
    sqlite_adapter? ? "length(#{column})" : "char_length(#{column})"
  end

  def comment_opener_position_sql(column)
    sqlite_adapter? ? "instr(#{column}, '<!--')" : "position('<!--' in #{column})"
  end

  def substring_sql(column, from, length)
    sqlite_adapter? ? "substr(#{column}, #{from}, #{length})" : "substring(#{column} from #{from} for #{length})"
  end

  def searchable_markdown(values,
    max_bytes: Source::JavascriptRenderer::MAX_RENDER_BYTES,
    max_batch_bytes: Source::JavascriptRenderer::MAX_COMMENT_PROJECTION_BATCH_BYTES)
    markdown_values = Array(values).map(&:to_s)
    projection_indexes = []
    markdown_values.each_with_index do |value, index|
      next unless value.include?("<!--")

      if value.bytesize > max_bytes
        markdown_values[index] = ""
      else
        projection_indexes << index
      end
    end

    batch = []
    batch_bytes = 0
    flush_batch = lambda do
      unless batch.empty?
        begin
          projected = Source::JavascriptRenderer.omit_markdown_comments_many(batch.map { |index| markdown_values[index] })
          raise "unexpected comment projection result" unless projected.is_a?(Array) && projected.length == batch.length

          batch.each_with_index { |index, position| markdown_values[index] = projected[position].to_s }
        rescue StandardError => error
          # Fail closed for this batch while retaining results from successful
          # batches and unaffected fields.
          Rails.logger.warn("Skipping a comment-bearing Markdown search batch after projection failure (#{error.class})")
          batch.each { |index| markdown_values[index] = "" }
        end
      end
      batch = []
      batch_bytes = 0
    end

    projection_indexes.each do |index|
      source_bytes = markdown_values[index].bytesize
      flush_batch.call if !batch.empty? && batch_bytes + source_bytes > max_batch_bytes
      batch << index
      batch_bytes += source_bytes
      flush_batch.call if source_bytes > max_batch_bytes
    end
    flush_batch.call
    markdown_values
  end

  def each_searchable_markdown_batch(values,
    max_bytes: Source::JavascriptRenderer::MAX_RENDER_BYTES,
    max_batch_bytes: Source::JavascriptRenderer::MAX_COMMENT_PROJECTION_BATCH_BYTES,
    &consumer)
    batch = []
    batch_bytes = 0
    flush_batch = lambda do
      unless batch.empty?
        searchable_markdown(batch, max_bytes: max_bytes, max_batch_bytes: max_batch_bytes).each(&consumer)
      end
      batch = []
      batch_bytes = 0
    end

    values.each do |raw_value|
      value = raw_value.to_s
      if value.bytesize > max_bytes
        flush_batch.call
        consumer.call("")
        next
      end
      flush_batch.call if !batch.empty? && batch_bytes + value.bytesize > max_batch_bytes
      batch << value
      batch_bytes += value.bytesize
      flush_batch.call if batch_bytes >= max_batch_bytes || batch.length >= MAX_WORK_SEARCH_BATCH_COUNT
    end
    flush_batch.call
  end

  def searchable_entries(works, clause_count)
    titles = searchable_markdown(works.map(&:title)).map { |title| title.to_s.strip }
    works.each_with_index.to_h do |work, index|
      title = titles[index]
      [work.id, {
        work: work,
        title: title,
        normalized_title: normalize(title),
        alias_contexts: Array.new(clause_count)
      }]
    end
  end

  def project_aliases(entries, clauses,
    max_render_bytes: Source::JavascriptRenderer::MAX_RENDER_BYTES,
    max_batch_bytes: Source::JavascriptRenderer::MAX_COMMENT_PROJECTION_BATCH_BYTES,
    max_scan_characters: MAX_SOURCE_SCAN_CHARACTERS)
    relevant = entries.values.select do |entry|
      entry[:work].document? && clauses.any? { |clause| !entry[:normalized_title].include?(clause) }
    end
    return if relevant.empty?

    metadata_batch = []
    metadata_bytes = 0
    flush = lambda do
      unless metadata_batch.empty?
        alias_ids = metadata_batch.map(&:first)
        aliases = DocumentAlias.where(id: alias_ids).order(:id).pluck(:id, :work_id, :alias_name)
        projected = searchable_markdown(aliases.map { |_, _, name| name.to_s })
        aliases.each_with_index do |(id, work_id, _name), index|
          entry = entries[work_id]
          next unless entry

          text = projected[index].to_s
          normalized_alias = normalize(text)
          clauses.each_with_index do |clause, clause_index|
            next if entry[:normalized_title].include?(clause) || entry[:alias_contexts][clause_index]
            next unless normalized_alias.include?(clause)

            entry[:alias_contexts][clause_index] = context_for(text, clause)
          end
        end
      end
      metadata_batch = []
      metadata_bytes = 0
    end

    relevant_ids = relevant.map { |entry| entry[:work].id }
    DocumentAlias.where(work_id: relevant_ids)
      .where("#{octet_length_sql('alias_name')} <= ?", max_render_bytes)
      .select(:id, :work_id, Arel.sql("#{octet_length_sql('alias_name')} AS alias_bytes"))
      .find_each(batch_size: MAX_WORK_SEARCH_BATCH_COUNT) do |alias_record|
        bytes = alias_record.read_attribute(:alias_bytes).to_i
        if !metadata_batch.empty? && (metadata_batch.length >= MAX_WORK_SEARCH_BATCH_COUNT || metadata_bytes + bytes > max_batch_bytes)
          flush.call
        end
        metadata_batch << [alias_record.id, alias_record.work_id]
        metadata_bytes += bytes
        flush.call if bytes > max_batch_bytes || metadata_batch.length >= MAX_WORK_SEARCH_BATCH_COUNT
      end
    flush.call

    DocumentAlias.where(work_id: relevant_ids)
      .where("#{octet_length_sql('alias_name')} > ?", max_render_bytes)
      .where("#{comment_opener_position_sql('alias_name')} = 0")
      .select(:id, :work_id, Arel.sql("#{character_length_sql('alias_name')} AS alias_characters"))
      .find_each(batch_size: MAX_WORK_SEARCH_BATCH_COUNT) do |alias_record|
        entry = entries[alias_record.work_id]
        next unless entry

        clause_indexes = clauses.each_index.reject do |index|
          entry[:normalized_title].include?(clauses[index]) || entry[:alias_contexts][index]
        end
        next if clause_indexes.empty?

        contexts = stream_alias_matches(
          alias_record.id,
          alias_record.read_attribute(:alias_characters).to_i,
          clauses,
          chunk_characters: max_scan_characters,
          indexes: clause_indexes
        )
        contexts.each_with_index do |context, index|
          next unless context
          next if entry[:normalized_title].include?(clauses[index]) || entry[:alias_contexts][index]

          entry[:alias_contexts][index] = context
        end
      end
  end

  def stream_alias_matches(alias_id, alias_characters, clauses,
    chunk_characters: MAX_SOURCE_SCAN_CHARACTERS,
    indexes: clauses.each_index.to_a)
    return Array.new(clauses.length) if indexes.empty?

    tail_characters = clauses.map(&:length).max.to_i + 256
    state = empty_match_state(clauses.length)
    position = 1
    while position <= alias_characters && indexes.any? { |index| !state[:contexts][index] }
      chunk = DocumentAlias.where(id: alias_id).pick(Arel.sql(substring_sql("alias_name", position, chunk_characters))).to_s
      break if chunk.empty?

      feed_clause_matches(state, chunk, clauses, tail_characters, indexes)
      position += chunk.length
    end
    finish_clause_matches(state, clauses, indexes)
    state[:contexts]
  end

  def project_sources(entries, clauses, add_result,
    max_render_bytes: Source::JavascriptRenderer::MAX_RENDER_BYTES,
    max_batch_bytes: Source::JavascriptRenderer::MAX_COMMENT_PROJECTION_BATCH_BYTES,
    max_source_scan_characters: MAX_SOURCE_SCAN_CHARACTERS)
    return if entries.empty?

    source_metadata = Work.where(id: entries.map { |entry| entry[:work].id }).pluck(
      :id,
      Arel.sql("#{octet_length_sql('source')} AS source_bytes"),
      Arel.sql("#{comment_opener_position_sql('source')} > 0 AS has_comment_opener"),
      Arel.sql("#{character_length_sql('source')} AS source_characters"),
      :lock_version
    )
    entries_by_id = entries.index_by { |entry| entry[:work].id }
    fetch_batch = []
    fetch_bytes = 0
    flush = lambda do
      unless fetch_batch.empty?
        rows = Work.where(id: fetch_batch.map(&:first)).order(:id).pluck(:id, :source)
        sources = rows.to_h { |id, source| [id, source.to_s] }
        projected = searchable_markdown(fetch_batch.map { |id, _bytes, _comment| sources.fetch(id, "") })
        fetch_batch.each_with_index do |(id, _bytes, _comment), index|
          entry = entries_by_id[id]
          next unless entry

          add_result.call(entry[:work], entry[:title], entry[:alias_contexts], projected[index])
        end
      end
      fetch_batch = []
      fetch_bytes = 0
    end

    source_metadata.each do |id, byte_count, has_comment_opener, source_characters, lock_version|
      entry = entries_by_id[id]
      next unless entry

      bytes = byte_count.to_i
      comment_bearing = ActiveModel::Type::Boolean.new.cast(has_comment_opener)
      if comment_bearing && bytes > max_render_bytes
        # Comment-bearing sources beyond the shared renderer's projection
        # bound are skipped rather than reparsed with host-specific Markdown
        # rules. Titles and aliases remain searchable above this source bound.
        add_result.call(entry[:work], entry[:title], entry[:alias_contexts], "")
        next
      end
      if !comment_bearing && bytes > max_batch_bytes
        flush.call
        source_matches = stream_source_matches(
          id,
          source_characters.to_i,
          clauses,
          chunk_characters: max_source_scan_characters,
          lock_version: lock_version.to_i
        )
        add_result.call(entry[:work], entry[:title], entry[:alias_contexts], "", source_matches)
        next
      end
      if !fetch_batch.empty? &&
          (fetch_batch.length >= MAX_SOURCE_PROJECTION_BATCH_COUNT || fetch_bytes + bytes > max_batch_bytes)
        flush.call
      end
      fetch_batch << [id, bytes, comment_bearing]
      fetch_bytes += bytes
      flush.call if bytes > max_batch_bytes || fetch_batch.length >= MAX_SOURCE_PROJECTION_BATCH_COUNT
    end
    flush.call
  end

  def stream_source_matches(work_id, source_characters, clauses,
    chunk_characters: MAX_SOURCE_SCAN_CHARACTERS, lock_version: nil)
    version = lock_version || Work.where(id: work_id).pick(:lock_version)
    return empty_source_matches(clauses) if version.nil?

    tail_characters = clauses.map(&:length).max.to_i + 256
    content = empty_match_state(clauses.length)
    headings = empty_match_state(clauses.length)
    line_state = { prefix: "", heading: nil }
    position = 1
    while position <= source_characters
      chunk = Work.where(id: work_id, lock_version: version)
        .pick(Arel.sql(substring_sql("source", position, chunk_characters))).to_s
      break if chunk.empty?

      feed_clause_matches(content, chunk, clauses, tail_characters)
      feed_heading_lines(chunk, line_state, headings, clauses, tail_characters)
      position += chunk.length
    end
    finish_heading_line(line_state, headings, clauses, tail_characters)
    finish_clause_matches(content, clauses)
    finish_clause_matches(headings, clauses)

    return empty_source_matches(clauses) unless Work.where(id: work_id, lock_version: version).exists?

    field_matches = clauses.each_index.map do |index|
      if headings[:contexts][index]
        :headings
      elsif content[:contexts][index]
        :content
      end
    end
    contexts = clauses.each_index.map { |index| headings[:contexts][index] || content[:contexts][index] }
    { field_matches: field_matches, contexts: contexts }
  end

  def empty_source_matches(clauses)
    { field_matches: Array.new(clauses.length), contexts: Array.new(clauses.length) }
  end

  def empty_match_state(clause_count)
    {
      raw_tail: "",
      normalized_tail: "",
      contexts: Array.new(clause_count),
      match_positions: Array.new(clause_count),
      characters_seen: 0
    }
  end

  def feed_clause_matches(state, text, clauses, tail_characters, indexes = nil)
    return if text.empty?

    previous_tail = state[:raw_tail]
    combined_start = [state[:characters_seen] - previous_tail.length, 0].max
    normalized_text = normalize(text)
    normalized = normalize(state[:normalized_tail] + normalized_text)
    raw = previous_tail + text
    normalized_raw = normalize(raw)
    (indexes || clauses.each_index).each do |index|
      clause = clauses[index]
      next if state[:contexts][index]

      if state[:match_positions][index].nil?
        next unless normalized.include?(clause)

        match_offset = normalized_raw.index(clause) || normalized.index(clause)
        state[:match_positions][index] = combined_start + match_offset if match_offset
      end
      next unless state[:match_positions][index]

      context_end = [180, state[:match_positions][index] + 110].max
      next if state[:characters_seen] + text.length < context_end

      state[:contexts][index] = normalized_raw.include?(clause) ? context_for(raw, clause) : context_for(clause, clause)
    end
    state[:normalized_tail] = normalized.last(tail_characters).to_s
    state[:raw_tail] = raw.last(tail_characters).to_s
    state[:characters_seen] += text.length
  end

  def finish_clause_matches(state, clauses, indexes = clauses.each_index)
    raw = state[:raw_tail]
    normalized = normalize(raw)
    indexes.each do |index|
      next if state[:contexts][index] || !state[:match_positions][index]

      state[:contexts][index] = normalized.include?(clauses[index]) ? context_for(raw, clauses[index]) : context_for(clauses[index], clauses[index])
    end
  end

  def feed_heading_lines(chunk, line_state, heading_state, clauses, tail_characters)
    cursor = 0
    while cursor < chunk.length
      newline = chunk.index("\n", cursor)
      if newline
        feed_heading_line(line_state, heading_state, chunk[cursor...newline].to_s, true, clauses, tail_characters)
        cursor = newline + 1
      else
        feed_heading_line(line_state, heading_state, chunk[cursor..].to_s, false, clauses, tail_characters)
        break
      end
    end
  end

  def feed_heading_line(line_state, heading_state, fragment, newline, clauses, tail_characters)
    remaining = fragment
    if line_state[:heading].nil?
      needed = [10 - line_state[:prefix].length, 0].max
      taken = [needed, fragment.length].min
      line_state[:prefix] += fragment.slice(0, taken).to_s
      remaining = fragment.slice(taken..).to_s
      status = heading_prefix_status(line_state[:prefix], complete: newline)
      unless status.nil?
        line_state[:heading] = status
        feed_clause_matches(heading_state, line_state[:prefix], clauses, tail_characters) if status
        line_state[:prefix] = ""
      end
    end
    feed_clause_matches(heading_state, remaining, clauses, tail_characters) if line_state[:heading]
    if newline
      if line_state[:heading].nil?
        status = heading_prefix_status(line_state[:prefix], complete: true)
        feed_clause_matches(heading_state, line_state[:prefix], clauses, tail_characters) if status
      end
      feed_clause_matches(heading_state, "\n", clauses, tail_characters) if line_state[:heading]
      line_state[:prefix] = ""
      line_state[:heading] = nil
    end
  end

  def finish_heading_line(line_state, heading_state, clauses, tail_characters)
    return unless line_state[:heading].nil?
    return unless heading_prefix_status(line_state[:prefix], complete: true)

    feed_clause_matches(heading_state, line_state[:prefix], clauses, tail_characters)
  end

  def heading_prefix_status(prefix, complete: false)
    return true if prefix.match?(/\A {0,3}\#{1,6}[ \t]/)
    return false if prefix.length >= 10 || complete

    nil
  end

  def score_work(work, clauses, title, alias_contexts, source, source_matches = nil)
    fields = if source_matches
      { title: title.to_s }
    else
      {
        title: title.to_s,
        aliases: "",
        headings: source.to_s.lines.select { |line| line.match?(/\A\s{0,3}\#{1,6}\s+/) }.join,
        content: source.to_s
      }
    end
    normalized_fields = fields.transform_values { |value| normalize(value) }

    field_matches = clauses.each_with_index.map do |clause, index|
      if normalized_fields[:title].include?(clause)
        :title
      elsif alias_contexts[index]
        :aliases
      elsif source_matches
        source_matches[:field_matches][index]
      else
        fields.keys.drop(2).find { |field| normalized_fields[field].include?(clause) }
      end
    end
    return [0, nil, nil] if field_matches.any?(&:nil?)

    weights = { title: 120, aliases: 100, headings: 75, content: 40 }
    score = field_matches.sum { |field| weights.fetch(field) }
    matched_field = field_matches.tally.max_by { |field, count| [count, weights.fetch(field)] }.first
    matched_in = { aliases: "alias", headings: "heading", content: "content" }.fetch(matched_field, "title")
    context_index = clauses.each_index.find do |index|
      if matched_field == :title
        normalized_fields[:title].include?(clauses[index])
      elsif matched_field == :aliases
        !!alias_contexts[index]
      elsif source_matches
        source_matches[:field_matches][index] == matched_field
      else
        normalized_fields[matched_field].include?(clauses[index])
      end
    end
    context_clause = clauses[context_index] || clauses.first

    context = if matched_field == :aliases && context_index
      alias_contexts[context_index]
    elsif source_matches && context_index
      source_matches[:field_matches][context_index] == matched_field ? source_matches[:contexts][context_index] : context_for(fields[matched_field], context_clause)
    else
      context_for(fields[matched_field], context_clause)
    end
    [score, matched_in, context]
  end

  def normalize(text)
    text.to_s.unicode_normalize(:nfkd).gsub(/\p{Mn}/, "").downcase.gsub(/\s+/, " ")
  end

  def context_for(text, clause)
    text = text.to_s.gsub(/\s+/, " ").strip
    return text.first(180) if clause.blank?

    position = normalize(text).index(clause) || 0
    start = [[position - 70, 0].max, [text.length - 180, 0].max].min
    snippet = text[start, 180].to_s
    prefix = start.positive? ? "…" : ""
    suffix = start + snippet.length < text.length ? "…" : ""
    "#{prefix}#{snippet}#{suffix}"
  end
end
