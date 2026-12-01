class WorkSearch
  DEFAULT_LIMIT = 12
  MAX_LIMIT = 30
  MAX_COMMENT_PROJECTION_BYTES_PER_REQUEST = 8 * 1024 * 1024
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
    @comment_projection_bytes_remaining = MAX_COMMENT_PROJECTION_BYTES_PER_REQUEST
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
    searchable_sources = searchable_markdown(candidates.map(&:source))

    candidates.zip(searchable_titles, searchable_aliases, searchable_sources).filter_map do |work, title, aliases, source|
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
      [score, work.updated_at.to_f, result]
    end.sort_by { |score, updated_at, result| [-score, -updated_at, result[:title].downcase, -result[:id].to_i] }.first(@limit).map(&:last)
  end

  private

  def query_clauses
    @query.scan(/"([^"]+)"|(\S+)/).filter_map do |phrase, word|
      clause = normalize(phrase.presence || word)
      clause.presence
    end
  end

  def searchable_markdown(values, max_bytes: Source::JavascriptRenderer::MAX_RENDER_BYTES)
    markdown_values = Array(values).map(&:to_s)
    markdown_values.map! do |value|
      next value unless value.include?("<!--")

      bytes = value.bytesize
      if bytes > max_bytes || bytes > @comment_projection_bytes_remaining
        ""
      else
        @comment_projection_bytes_remaining -= bytes
        value
      end
    end
    Source::JavascriptRenderer.omit_markdown_comments_many(markdown_values)
  rescue StandardError => error
    # Search is best-effort: if the bounded JS projection fails, do not expose
    # note text or fail the whole workspace query. Unaffected fields stay usable.
    Rails.logger.warn("Skipping comment-bearing Markdown fields during work search after projection failure (#{error.class})")
    markdown_values.map { |value| value.include?("<!--") ? "" : value }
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
