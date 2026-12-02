class Document < Work
  WORK_TYPE = "document".freeze
  DEFAULT_SOURCE = "# Untitled document".freeze

  def self.available_default_source(workspace: Workspace.default)
    title = "Untitled document"
    suffix = 2
    while exists?(workspace: workspace, title: title)
      title = "Untitled document #{suffix}"
      suffix += 1
    end
    # New Works start with visible source metadata showing only the workspace
    # theme default. The value is read from the workspace so a changed default
    # flows into new sources; it is never hardcoded here.
    resolved = workspace || Workspace.default
    "---\ntheme: #{resolved.default_theme}\n---\n# #{title}"
  end

  before_validation :derive_title_from_source, if: -> { persisted? && will_save_change_to_source? }

  default_scope { where(kind: WORK_TYPE) }

  validates :title, uniqueness: { scope: [:workspace_id, :kind] }
  validate :portable_document_key_is_unique
  after_update :sync_document_detail_key, if: :saved_change_to_source?

  def document_key
    if new_record? || will_save_change_to_source?
      Source::Document.portable_document_link_metadata(source)[:document_key].presence || document_detail&.document_key
    else
      document_detail&.document_key
    end
  end

  def canonical_link
    document_detail&.canonical_link || "[[#{title}]]"
  end

  def aliases
    document_aliases.order(:created_at, :id)
  end

  def self.resolve_link(token, workspace: Workspace.default)
    token = token.to_s
    if (key = document_key_token(token))
      joins(:document_detail).find_by(document_details: { document_key: key })
    else
      alias_record = DocumentAlias.find_by(workspace: workspace, alias_name: token)
      alias_record && find_by(id: alias_record.work_id)
    end
  end

  def self.document_key_token(token)
    prefix, key = token.to_s.split(":", 2)
    key if %w[document id].include?(prefix) && key && !key.empty?
  end

  def outgoing_link_tokens
    if materialized_document_links? && !cached_document_link_tokens_omitted?
      cached_document_link_tokens.map do |token|
        DocumentLinks::Parser::Token.new(title: token.fetch("title"), start: token.fetch("start"), end: token.fetch("end"))
      end
    elsif materialized_document_links?
      DocumentLink.where(source_work_id: id).order(:start_offset)
        .pluck(:link_title, :start_offset, :end_offset)
        .map { |title, start_offset, end_offset| DocumentLinks::Parser::Token.new(title:, start: start_offset, end: end_offset) }
    else
      DocumentLinks::Parser.parse(source)
    end
  end

  def outgoing_documents
    targets = linked_context_targets(nil)
    resolved = resolve_link_targets(targets.map(&:first))
    targets.filter_map { |target, _display| resolved[target] }.uniq(&:id)
  end

  def unresolved_link_tokens
    resolved_outgoing_tokens.filter_map { |token, document| token unless document }
  end

  # The linked-context panel is a summary, not an occurrence inspector. Keep
  # its result bounded and resolve each distinct rendered target once even
  # when a large source repeats the same wiki link thousands of times.
  def linked_context(limit: 100)
    limit = limit.to_i.clamp(1, 100)
    targets = linked_context_targets(limit + 1)
    truncated = targets.length > limit
    targets = targets.first(limit)
    resolved = resolve_link_targets(targets.map(&:first))
    {
      outgoing: targets.filter_map { |target, _display| resolved[target] }.uniq(&:id),
      unresolved: targets.filter_map { |target, display| display unless resolved[target] },
      truncated: truncated
    }
  end

  def incoming_backlinks
    key = document_key
    tokens = [title, key, "document:#{key}", "id:#{key}", *document_aliases.map(&:alias_name)].compact_blank.uniq
    tokens = resolve_link_targets(tokens).filter_map do |token, document|
      token if document&.id == id
    end
    return self.class.none if tokens.empty?

    digests = tokens.map { |token| Digest::SHA256.hexdigest(token) }
    ids = DocumentLink.where(workspace_id: workspace_id, target_token_digest: digests)
      .where.not(source_work_id: id).distinct.pluck(:source_work_id)
    self.class.select(:id, :workspace_id, :title, :kind).where(id: ids).order(:title, :id)
  end

  private

  def derive_title
    self.title = Source::Document.extract_first_h1(source.to_s).presence || default_title
  end

  def derive_title_from_source
    derive_title
  end

  def resolved_outgoing_tokens
    tokens = outgoing_link_tokens
    targets = resolve_link_targets(tokens.map { |token| DocumentLinks::Parser.target_token(token.title) })
    tokens.map do |token|
      [token, targets[DocumentLinks::Parser.target_token(token.title)]]
    end
  end

  def linked_context_targets(limit)
    if materialized_document_links?
      relation = DocumentLink.where(source_work_id: id).group(:target_token).order(:target_token)
      relation = relation.limit(limit) if limit
      return relation.pluck(:target_token, Arel.sql("MIN(link_title)"))
    end

    targets = []
    seen = {}
    DocumentLinks::Parser.each_streaming(source) do |token|
      target = DocumentLinks::Parser.target_token(token.title)
      next if target.empty? || seen[target]

      seen[target] = true
      targets << [target, token.title]
      break if limit && targets.length >= limit
    end
    targets
  end

  def resolve_link_targets(targets)
    targets = targets.uniq
    names = targets
    aliases = DocumentAlias.where(workspace_id: workspace_id, alias_name: names).pluck(:alias_name, :work_id).to_h
    document_keys = names.filter_map { |name| self.class.document_key_token(name) }
    keyed = document_keys.empty? ? {} : self.class.joins(:document_detail)
      .where(document_details: { document_key: document_keys }).pluck("document_details.document_key", "works.id").to_h
    documents = self.class.select(:id, :workspace_id, :title, :kind)
      .where(id: (aliases.values + keyed.values).uniq).index_by(&:id)
    targets.to_h do |name|
      key = self.class.document_key_token(name)
      id = key ? keyed[key] : aliases[name]
      [name, documents[id]]
    end
  end

  def materialized_document_links?
    self[:derived_metadata_version].to_i == 1 && !will_save_change_to_source?
  end

  def portable_document_key_is_unique
    key = Source::Document.portable_document_link_metadata(source)[:document_key]
    return if key.blank? || !DocumentDetail.where(document_key: key).where.not(work_id: id).exists?

    errors.add(:source, "contains a document key that is already in use")
  end

  def sync_document_detail_key
    key = Source::Document.portable_document_link_metadata(source)[:document_key]
    detail = document_detail
    detail.update!(document_key: key) if key.present? && detail&.document_key != key
  end
end
