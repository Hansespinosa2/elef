class WorkSearch
  DEFAULT_LIMIT = 12
  MAX_LIMIT = 30
  MAX_SOURCE_PROJECTION_BATCH_COUNT = 64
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
    candidates = candidates.includes(:document_aliases).to_a
    searchable_titles = searchable_markdown(candidates.map(&:title)).map(&:strip)
    alias_entries = candidates.map do |work|
      work.document? ? work.document_aliases.map(&:alias_name) : []
    end
    projected_aliases = searchable_markdown(alias_entries.flatten)
    alias_cursor = 0
    searchable_aliases = alias_entries.map do |aliases|
      values = projected_aliases.slice(alias_cursor, aliases.length) || []
      alias_cursor += aliases.length
      values.join(" ")
    end
    best = []
    add_result = lambda do |work, title, aliases, source|
      score, matched_in, context = score_work(work, clauses, title, aliases, source)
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

    source_batch = []
    source_batch_bytes = 0
    flush_source_batch = lambda do
      unless source_batch.empty?
        projected_sources = searchable_markdown(source_batch.map { |entry| entry[:source] })
        source_batch.each_with_index do |entry, index|
          add_result.call(entry[:work], entry[:title], entry[:aliases], projected_sources[index])
        end
      end
      source_batch = []
      source_batch_bytes = 0
    end

    candidates.each_with_index do |work, index|
      title = searchable_titles[index]
      aliases = searchable_aliases[index]
      unless source_needed_for_query?(clauses, title, aliases)
        add_result.call(work, title, aliases, "")
        next
      end

      source = work.source.to_s
      unless source.include?("<!--")
        add_result.call(work, title, aliases, source)
        next
      end

      if source.bytesize > Source::JavascriptRenderer::MAX_RENDER_BYTES
        add_result.call(work, title, aliases, "")
        next
      end

      source_bytes = source.bytesize
      if !source_batch.empty? &&
          (source_batch.length >= MAX_SOURCE_PROJECTION_BATCH_COUNT ||
            source_batch_bytes + source_bytes > Source::JavascriptRenderer::MAX_COMMENT_PROJECTION_BATCH_BYTES)
        flush_source_batch.call
      end
      source_batch << { work: work, title: title, aliases: aliases, source: source }
      source_batch_bytes += source_bytes
      flush_source_batch.call if source_bytes > Source::JavascriptRenderer::MAX_COMMENT_PROJECTION_BATCH_BYTES
    end
    flush_source_batch.call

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

  def source_needed_for_query?(clauses, title, aliases)
    normalized_metadata = [title, aliases].map { |value| normalize(value) }
    clauses.any? do |clause|
      normalized_metadata.none? { |field| field.include?(clause) }
    end
  end

  def score_work(work, clauses, title, aliases, source)
    fields = {
      title: title.to_s,
      aliases: aliases.to_s,
      headings: source.to_s.lines.select { |line| line.match?(/\A\s{0,3}\#{1,6}\s+/) }.join,
      content: source.to_s
    }
    normalized_fields = fields.transform_values { |value| normalize(value) }

    field_matches = clauses.map do |clause|
      fields.keys.find { |field| normalized_fields[field].include?(clause) }
    end
    return [0, nil, nil] if field_matches.any?(&:nil?)

    weights = { title: 120, aliases: 100, headings: 75, content: 40 }
    score = field_matches.sum { |field| weights.fetch(field) }
    matched_field = field_matches.tally.max_by { |field, count| [count, weights.fetch(field)] }.first
    matched_in = { aliases: "alias", headings: "heading", content: "content" }.fetch(matched_field, "title")
    context_clause = clauses.find { |clause| normalized_fields[matched_field].include?(clause) } || clauses.first

    [score, matched_in, context_for(fields[matched_field], context_clause)]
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
