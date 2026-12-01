class WorkSearch
  DEFAULT_LIMIT = 12
  MAX_LIMIT = 30
  MAX_WORK_SEARCH_BATCH_COUNT = 64
  MAX_SOURCE_PROJECTION_BATCH_COUNT = 32
  MAX_SOURCE_SCAN_CHARACTERS = 4 * 1024 * 1024
  MAX_SOURCE_SCAN_LINE_CHARACTERS = 256 * 1024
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
        title: title,
        url: work.document? ? Rails.application.routes.url_helpers.document_path(work) : Rails.application.routes.url_helpers.presentation_path(work),
        updated_at: work.updated_at.iso8601,
        score: score,
        matched_in: matched_in,
        context: context
      }
      best << [score, work.updated_at.to_f, result]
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
    results.sort_by do |score, updated_at, result|
      [-score, -updated_at, result[:title].downcase, -result[:id].to_i]
    end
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
      .where("octet_length(alias_name) <= ?", max_render_bytes)
      .select(:id, :work_id, Arel.sql("octet_length(alias_name) AS alias_bytes"))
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
      .where("octet_length(alias_name) > ?", max_render_bytes)
      .where("position('<!--' in alias_name) = 0")
      .select(:id, :work_id, Arel.sql("char_length(alias_name) AS alias_characters"))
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
    state = { raw_tail: "", normalized_tail: "", contexts: Array.new(clauses.length) }
    position = 1
    while position <= alias_characters && indexes.any? { |index| !state[:contexts][index] }
      chunk = DocumentAlias.where(id: alias_id).pick(Arel.sql("substring(alias_name from #{position} for #{chunk_characters})")).to_s
      break if chunk.empty?

      feed_clause_matches(state, chunk, clauses, tail_characters, indexes)
      position += chunk.length
    end
    state[:contexts]
  end

  def project_sources(entries, clauses, add_result,
    max_render_bytes: Source::JavascriptRenderer::MAX_RENDER_BYTES,
    max_batch_bytes: Source::JavascriptRenderer::MAX_COMMENT_PROJECTION_BATCH_BYTES,
    max_source_scan_characters: MAX_SOURCE_SCAN_CHARACTERS)
    return if entries.empty?

    source_metadata = Work.where(id: entries.map { |entry| entry[:work].id }).pluck(
      :id,
      Arel.sql("octet_length(source) AS source_bytes"),
      Arel.sql("position('<!--' in source) > 0 AS has_comment_opener"),
      Arel.sql("char_length(source) AS source_characters")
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

    source_metadata.each do |id, byte_count, has_comment_opener, source_characters|
      entry = entries_by_id[id]
      next unless entry

      bytes = byte_count.to_i
      if has_comment_opener && bytes > max_render_bytes
        source_matches = stream_fenced_code_matches(
          id,
          source_characters.to_i,
          clauses,
          chunk_characters: max_source_scan_characters
        )
        add_result.call(entry[:work], entry[:title], entry[:alias_contexts], "", source_matches)
        next
      end
      if !has_comment_opener && bytes > max_batch_bytes
        flush.call
        source_matches = stream_source_matches(
          id,
          source_characters.to_i,
          clauses,
          chunk_characters: max_source_scan_characters
        )
        add_result.call(entry[:work], entry[:title], entry[:alias_contexts], "", source_matches)
        next
      end
      if !fetch_batch.empty? &&
          (fetch_batch.length >= MAX_SOURCE_PROJECTION_BATCH_COUNT || fetch_bytes + bytes > max_batch_bytes)
        flush.call
      end
      fetch_batch << [id, bytes, has_comment_opener]
      fetch_bytes += bytes
      flush.call if bytes > max_batch_bytes || fetch_batch.length >= MAX_SOURCE_PROJECTION_BATCH_COUNT
    end
    flush.call
  end

  def stream_source_matches(work_id, source_characters, clauses, chunk_characters: MAX_SOURCE_SCAN_CHARACTERS)
    tail_characters = clauses.map(&:length).max.to_i + 256
    content = { raw_tail: "", normalized_tail: "", contexts: Array.new(clauses.length) }
    headings = { raw_tail: "", normalized_tail: "", contexts: Array.new(clauses.length) }
    line_state = { prefix: "", heading: nil }
    position = 1
    while position <= source_characters
      chunk = Work.where(id: work_id).pick(Arel.sql("substring(source from #{position} for #{chunk_characters})")).to_s
      break if chunk.empty?

      feed_clause_matches(content, chunk, clauses, tail_characters)
      feed_heading_lines(chunk, line_state, headings, clauses, tail_characters)
      position += chunk.length
    end
    finish_heading_line(line_state, headings, clauses, tail_characters)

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

  def stream_fenced_code_matches(work_id, source_characters, clauses, chunk_characters: MAX_SOURCE_SCAN_CHARACTERS)
    tail_characters = clauses.map(&:length).max.to_i + 256
    contexts = Array.new(clauses.length)
    block_state = nil
    line_buffer = ""
    fence = nil
    inside_comment = false
    stopped = false
    list_indents_by_quote_depth = Hash.new { |indents, depth| indents[depth] = [] }
    merge_block = lambda do
      if block_state
        block_state[:contexts].each_with_index do |context, index|
          contexts[index] ||= context
        end
      end
      block_state = nil
    end
    process_line = lambda do |raw_line|
      if fence
        line = strip_markdown_quote_prefixes(raw_line, fence[:quote_depth])
        if line.nil?
          merge_block.call
          fence = nil
          process_line.call(raw_line)
          next
        end
        line = strip_markdown_fence_indent(line, fence[:list_indent])
        if line.nil?
          merge_block.call
          fence = nil
          process_line.call(raw_line)
          next
        end
        marker = /\A {0,3}(`{3,}|~{3,})(.*)\z/.match(line)
        if marker && marker[1][0] == fence[:character] && marker[1].length >= fence[:length] && marker[2].strip.empty?
          merge_block.call
          fence = nil
        else
          feed_clause_matches(block_state, "#{line}\n", clauses, tail_characters)
        end
      else
        line = raw_line
        visible_line = +""
        cursor = 0
        while cursor < line.length
          if inside_comment
            closer = line.index("-->", cursor)
            break unless closer

            inside_comment = false
            cursor = closer + 3
            next
          end
          opener = line.index("<!--", cursor)
          unless opener
            visible_line << line.slice(cursor..).to_s
            break
          end
          visible_line << line.slice(cursor...opener).to_s
          inside_comment = true
          cursor = opener + 4
        end
        list_line, list_quote_depth = strip_markdown_quote_container(visible_line)
        update_markdown_list_context(list_line, list_indents_by_quote_depth[list_quote_depth])
        fence_line, quote_depth, list_indent = strip_markdown_fence_prefix(visible_line)
        if list_indent.zero? && (container_indent = list_indents_by_quote_depth[quote_depth].last)
          leading_whitespace = /\A[ \t]*/.match(fence_line)&.[](0).to_s
          leading_columns = markdown_indent_columns(leading_whitespace)
          if leading_columns >= container_indent && leading_columns <= container_indent + 3
            fence_line = strip_markdown_fence_indent(fence_line, container_indent).to_s
            list_indent = container_indent
          end
        end
        marker = /\A {0,3}(`{3,}|~{3,})(.*)\z/.match(fence_line)
        if marker && !(marker[1].start_with?("`") && marker[2].include?("`"))
          fence = {
            character: marker[1][0],
            length: marker[1].length,
            quote_depth: quote_depth,
            list_indent: list_indent
          }
          block_state = { raw_tail: "", normalized_tail: "", contexts: Array.new(clauses.length) }
        end
      end
    end

    position = 1
    while position <= source_characters && !stopped
      chunk = Work.where(id: work_id).pick(Arel.sql("substring(source from #{position} for #{chunk_characters})")).to_s
      break if chunk.empty?

      buffer = line_buffer + chunk
      line_start = 0
      reached_end = position + chunk.length - 1 >= source_characters
      index = 0
      while index < buffer.length
        character = buffer[index]
        if character == "\r" || character == "\n"
          break if character == "\r" && index + 1 == buffer.length && !reached_end

          process_line.call(buffer.slice(line_start...index).to_s)
          index += 1 if character == "\r" && buffer[index + 1] == "\n"
          line_start = index + 1
        end
        index += 1
      end
      line_buffer = buffer.slice(line_start..).to_s
      stopped = true if line_buffer.length > MAX_SOURCE_SCAN_LINE_CHARACTERS
      position += chunk.length
    end
    process_line.call(line_buffer) if !stopped && !line_buffer.empty?
    merge_block.call

    {
      field_matches: contexts.map { |context| context ? :content : nil },
      contexts: contexts
    }
  end

  def strip_markdown_fence_prefix(line)
    cursor = 0
    quote_depth = 0
    list_indent = 0
    loop do
      whitespace = /\A[ \t]{0,3}/.match(line.slice(cursor..).to_s)&.[](0).to_s
      marker_cursor = cursor + whitespace.length
      if line[marker_cursor] == ">"
        cursor = marker_cursor
        quote_depth += 1
        cursor += 1
        cursor += 1 if line[cursor] == " " || line[cursor] == "\t"
        next
      end
      list_marker = /\A(?:[-+*]|\d{1,9}[.)])(?:[ \t]+|$)/.match(line.slice(marker_cursor..).to_s)
      if list_marker
        list_indent += markdown_indent_columns(whitespace) + markdown_indent_columns(list_marker[0])
        cursor = marker_cursor + list_marker[0].length
        next
      end
      break
    end
    [line.slice(cursor..).to_s, quote_depth, list_indent]
  end

  def strip_markdown_fence_indent(line, columns)
    return line if columns.zero?
    return "" if line.strip.empty?

    cursor = 0
    indentation = 0
    while cursor < line.length && indentation < columns
      case line[cursor]
      when " "
        indentation += 1
      when "\t"
        indentation += 4 - (indentation % 4)
      else
        break
      end
      cursor += 1
    end
    return nil if indentation < columns

    line.slice(cursor..).to_s
  end

  def markdown_indent_columns(value)
    value.each_char.sum { |character| character == "\t" ? 4 : 1 }
  end

  def update_markdown_list_context(line, list_indents)
    return if line.strip.empty?

    whitespace = /\A[ \t]*/.match(line)&.[](0).to_s
    indentation = markdown_indent_columns(whitespace)
    list_indents.pop while list_indents.any? && indentation < list_indents.last
    marker = /\A(?:[-+*]|\d{1,9}[.)])(?:[ \t]+|$)/.match(line.slice(whitespace.length..).to_s)
    list_indents << indentation + markdown_indent_columns(marker[0]) if marker
  end

  def strip_markdown_quote_container(line)
    cursor = 0
    quote_depth = 0
    loop do
      whitespace = /\A[ \t]{0,3}/.match(line.slice(cursor..).to_s)&.[](0).to_s
      marker_cursor = cursor + whitespace.length
      break unless line[marker_cursor] == ">"

      cursor = marker_cursor + 1
      cursor += 1 if line[cursor] == " " || line[cursor] == "\t"
      quote_depth += 1
    end

    [quote_depth.zero? ? line : line.slice(cursor..).to_s, quote_depth]
  end

  def strip_markdown_quote_prefixes(line, quote_depth)
    return line if quote_depth.zero?

    cursor = 0
    quote_depth.times do
      whitespace = /\A[ \t]{0,3}/.match(line.slice(cursor..).to_s)&.[](0).to_s
      cursor += whitespace.length
      return nil unless line[cursor] == ">"

      cursor += 1
      cursor += 1 if line[cursor] == " " || line[cursor] == "\t"
    end
    line.slice(cursor..).to_s
  end

  def feed_clause_matches(state, text, clauses, tail_characters, indexes = nil)
    return if text.empty?

    normalized_text = normalize(text)
    normalized = normalize(state[:normalized_tail] + normalized_text)
    raw = state[:raw_tail] + text
    (indexes || clauses.each_index).each do |index|
      clause = clauses[index]
      next if state[:contexts][index] || !normalized.include?(clause)

      state[:contexts][index] = normalize(raw).include?(clause) ? context_for(raw, clause) : context_for(clause, clause)
    end
    state[:normalized_tail] = normalized.last(tail_characters).to_s
    state[:raw_tail] = raw.last(tail_characters).to_s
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
