require "securerandom"

class Work < ApplicationRecord
  self.table_name = "works"

  WORK_TYPES = %w[document presentation].freeze
  CHECKPOINT_INTERVAL = 30.seconds
  MAX_SOURCE_BYTES = 50 * 1024 * 1024
  MAX_LINEAGE_PREVIEW_BYTES = 16 * 1024
  MAX_LINEAGE_PREVIEW_BLOCKS = 32
  MAX_LINEAGE_PREVIEW_MARKDOWN_BYTES = 8 * 1024
  MAX_READER_PREVIEW_BYTES = 256 * 1024

  def self.authorize_derived_metadata_writer!
    return unless connection.adapter_name == "PostgreSQL"

    connection.select_value("SELECT set_config('elef.derived_metadata_writer', '1', true)")
  end

  belongs_to :workspace
  belongs_to :latest_checkpoint, class_name: "WorkRevision", optional: true
  belongs_to :published_release, class_name: "PresentationRelease", optional: true

  has_many :presentation_releases, dependent: :delete_all
  has_many :work_revisions, dependent: :delete_all
  alias_method :revisions, :work_revisions
  has_one :document_detail, dependent: :destroy
  has_one :presentation_detail, dependent: :destroy
  has_many :document_aliases, -> { order(:created_at, :id) }, dependent: :destroy
  has_many_attached :assets

  before_validation :normalize_source
  before_validation :ensure_work_type
  before_validation :derive_title, if: -> { title.blank? }
  before_validation :ensure_workspace
  before_validation :ensure_created_at
  before_save :authorize_derived_metadata_writer
  before_save :record_document_alias, if: :persisted_document_title_changed?
  before_save :materialize_preview_metadata, if: :preview_source_changed?
  before_save :materialize_search_fields, if: :search_source_changed?
  after_create :ensure_kind_details
  after_create :create_initial_revision
  after_create :persist_pending_lineage
  after_create :record_document_alias
  after_create :materialize_lineage_card_media_path
  after_save :refresh_search_vectors, if: :search_index_changed?
  after_save :sync_search_short_grams, if: -> {
    search_index_changed? || saved_change_to_source? || saved_change_to_search_aliases_raw?
  }
  after_save :sync_search_overflow_chunks, if: :search_overflow_chunks_need_sync?
  after_save :sync_document_links, if: :document_links_changed?
  before_destroy :clear_published_release_reference, prepend: true

  validates :title, presence: true, length: { maximum: 120 }
  validates :kind, inclusion: { in: WORK_TYPES }
  validate :work_type_matches_model
  validate :source_within_storage_limit, if: :will_save_change_to_source?

  scope :recent_first, -> { order(updated_at: :desc, id: :desc) }
  scope :presentations, -> { where(kind: "presentation") }
  scope :documents, -> { where(kind: "document") }

  def presentation?
    kind == "presentation"
  end

  def document?
    kind == "document"
  end

  def parent
    return unless presentation?

    PresentationLineageEdge.find_by(child_work_id: id)&.parent_work
  end

  def fork_type
    return unless presentation?

    PresentationLineageEdge.find_by(child_work_id: id)&.fork_type
  end

  def fork_parent_title
    return unless presentation?

    edge = PresentationLineageEdge.find_by(child_work_id: id)
    edge&.parent_title_snapshot || edge&.parent_work&.title
  end

  def work_type
    kind
  end

  def work_type=(value)
    self.kind = value
  end

  def parsed_document(source_override = nil)
    if source_override
      return Source::Document.parse(
        source_override.to_s,
        source_name: title.presence || default_title,
        mode: kind.to_sym
      )
    end

    @parsed_document ||= Source::Document.parse(
      source.to_s,
      source_name: title.presence || default_title,
      mode: kind.to_sym
    )
  end

  alias document parsed_document

  def slides
    reader_preview_document.slides
  end

  def blocks
    slides.flat_map(&:blocks)
  end

  def theme
    style_overrides[:theme] || workspace_style_defaults[:theme]
  end

  def typography
    style_overrides[:typography] || workspace_style_defaults[:typography]
  end

  def theme_override
    style_overrides[:theme]
  end

  def typography_override
    style_overrides[:typography]
  end

  # Canonical presentation theme (color + font pair) derived from the
  # resolved legacy theme/typography values. Mirrors presentationTheme() in
  # packages/work-model/src/document_map.ts exactly, including normalization
  # (quoted/padded/legacy values); stored values are untouched.
  def presentation_theme
    # Explicit front-matter overrides are normalized when materialized; the
    # workspace values are validated by Workspace. Resolve defaults at read
    # time so changing workspace appearance never leaves stale card metadata.
    theme_value = theme.to_s
    typography_value = typography.to_s
    unless %w[light dark match].include?(theme_value) && %w[book modern technical].include?(typography_value)
      return Source::JavascriptRenderer.presentation_theme(theme_value, typography_value)
    end

    if theme_value == "dark"
      "modern-dark"
    elsif typography_value == "technical"
      "technical-light"
    else
      "book-light"
    end
  end

  def theme=(value)
    self.source = Source::Document.with_front_matter_value(
      source.to_s,
      "theme",
      value.blank? ? nil : Source::Document.normalize_theme_value(value)
    )
  end

  def typography=(value)
    self.source = Source::Document.with_front_matter_value(
      source.to_s,
      "typography",
      value.blank? ? nil : Source::Document.normalize_typography_value(value)
    )
  end

  def preview_warnings
    return cached_preview_warnings if self[:derived_metadata_version].to_i == 1

    reader_preview_document.warnings
  end

  def reader_preview_limited?
    source.to_s.bytesize > Source::JavascriptRenderer::MAX_RENDER_BYTES
  end

  def reader_preview_source
    value = source.to_s
    return value unless reader_preview_limited?

    limit = [MAX_READER_PREVIEW_BYTES, Source::JavascriptRenderer::MAX_RENDER_BYTES].min
    value.byteslice(0, limit).to_s.scrub
  end

  def reader_preview_document
    return parsed_document unless reader_preview_limited?

    @reader_preview_document ||= Source::Document.parse(
      reader_preview_source,
      source_name: title.presence || default_title,
      mode: kind.to_sym
    )
  end

  def cached_preview_warnings
    JSON.parse(self[:preview_warnings].presence || "[]")
  rescue JSON::ParserError, TypeError
    []
  end

  def cached_document_link_tokens
    JSON.parse(self[:document_link_tokens].presence || "[]")
  rescue JSON::ParserError, TypeError
    []
  end

  def lineage_preview_slide
    return reader_preview_document.slides.first unless self[:derived_metadata_version].to_i == 1

    preview = JSON.parse(self[:presentation_card_preview].presence || "{}", symbolize_names: true)
    slide = preview[:slide]
    slide && Source::Document.slide_from_structure(slide, source_name: title.to_s, index: 0)
  rescue JSON::ParserError, TypeError
    reader_preview_document.slides.first
  end

  def lineage_preview_margin_settings
    return reader_preview_document.margin_settings unless self[:derived_metadata_version].to_i == 1

    preview = JSON.parse(self[:presentation_card_preview].presence || "{}", symbolize_names: true)
    settings = preview[:margin_settings]
    required = %i[section subsection footnote slide_count]
    return reader_preview_document.margin_settings unless settings.is_a?(Hash) &&
      required.all? { |key| settings.key?(key) && !settings[key].nil? }

    Source::Document.margin_settings_from_structure(settings)
  rescue JSON::ParserError, TypeError
    reader_preview_document.margin_settings
  end

  def lineage_preview_html
    return "" unless self[:derived_metadata_version].to_i == 1

    preview = JSON.parse(self[:presentation_card_preview].presence || "{}")
    preview["lineage_card_html"].to_s
  rescue JSON::ParserError, TypeError
    ""
  end

  def refresh_search_aliases!
    return unless document? && has_attribute?(:search_aliases) &&
      has_attribute?(:search_alias_version) && has_attribute?(:search_overflow_mask)

    3.times do
      expected_source = source.to_s
      expected_title = title.to_s
      expected_aliases_raw = self[:search_aliases_raw].presence || "[]"
      expected_lock_version = self[:lock_version].to_i
      expected_search_alias_version = self[:search_alias_version].to_i
      portable_aliases = Source::Document.portable_document_link_metadata(expected_source)[:aliases]
      aliases = (portable_aliases + document_aliases.order(:created_at, :id).pluck(:alias_name))
        .map(&:to_s).map(&:strip).reject(&:blank?).uniq
      visible_values = project_search_markdown_values([expected_title] + aliases)
      visible_title = visible_values.shift.to_s
      aliases = visible_values.map(&:strip).reject(&:blank?).uniq
      raw_aliases = JSON.generate(aliases)
      normalized, aliases_overflow = WorkSearchText.normalize_with_limit(([visible_title] + aliases).join(" "))
      expected_overflow_mask = self[:search_overflow_mask].to_i
      overflow_mask = (expected_overflow_mask & ~2) | (aliases_overflow ? 2 : 0)
      if expected_aliases_raw == raw_aliases && self[:search_aliases].to_s == normalized &&
          expected_overflow_mask == overflow_mask
        unchanged = Work.where(
          id: id,
          source: expected_source,
          title: expected_title,
          search_aliases_raw: expected_aliases_raw,
          search_aliases: normalized,
          search_overflow_mask: expected_overflow_mask,
          search_alias_version: expected_search_alias_version,
          lock_version: expected_lock_version
        ).exists?
        return true if unchanged
      end

      updated = Work.transaction do
        self.class.authorize_derived_metadata_writer!
        count = Work.where(
          id: id,
          source: expected_source,
          title: expected_title,
          search_aliases_raw: expected_aliases_raw,
          search_overflow_mask: expected_overflow_mask,
          search_alias_version: expected_search_alias_version,
          lock_version: expected_lock_version
        )
          .update_all(
            search_aliases: normalized,
            search_aliases_raw: raw_aliases,
            search_overflow_mask: overflow_mask,
            search_alias_version: expected_search_alias_version + 1,
            lock_version: expected_lock_version
          )
        if count.positive?
          self[:search_aliases_raw] = raw_aliases
          self[:search_aliases] = normalized
          self[:search_overflow_mask] = overflow_mask
          self[:search_alias_version] = expected_search_alias_version + 1
          refresh_search_vectors(["search_aliases"])
          sync_search_short_grams(["search_aliases"])
        end
        count
      end
      return true if updated.positive?

      reload
    end
    false
  end

  def preview_html
    preview_workspace = workspace || Workspace.default
    Source::BlockRenderer.render(
      reader_preview_source,
      source_name: title,
      parsed: reader_preview_document,
      documents: Document.where(workspace: preview_workspace),
      workspace: preview_workspace,
      media_resolver: WorkAssets.resolver_for(self)
    )
  end

  def source=(value)
    @parsed_document = nil
    clear_derived_source_caches
    super
  end

  def workspace=(value)
    @workspace_style_defaults = nil
    super
  end

  def workspace_id=(value)
    @workspace_style_defaults = nil
    super
  end

  def reload(*)
    clear_derived_source_caches
    super
  end

  def title=(value)
    @parsed_document = nil
    super
  end

  def default_title
    document? ? "Untitled document" : "Untitled presentation"
  end

  def draft_digest
    WorkRevision.digest(source)
  end

  def revision_token
    "#{lock_version}:#{draft_digest}"
  end

  def published_release_status
    return "unpublished" unless presentation? && published_release

    published_release.stale? ? "stale" : "current"
  end

  def current_revision
    latest_checkpoint || work_revisions.checkpoints.order(id: :desc).first
  end

  def checkpoint_due?
    latest_checkpoint.blank? || latest_checkpoint.updated_at <= CHECKPOINT_INTERVAL.ago
  end

  def set_initial_revision_metadata(reason:, metadata: {})
    @initial_revision_reason = reason
    @initial_revision_metadata = metadata
  end

  def initial_revision_reason
    @initial_revision_reason || "checkpoint"
  end

  def initial_revision_metadata
    @initial_revision_metadata || {}
  end

  private

  def authorize_derived_metadata_writer
    self.class.authorize_derived_metadata_writer!
  end

  def style_overrides
    @style_overrides ||= begin
      cached = cached_presentation_metadata
      if cached&.key?(:style_overrides) && !new_record? && !will_save_change_to_source?
        (cached[:style_overrides] || {}).transform_keys(&:to_sym)
      elsif has_attribute?(:source)
        Source::Document.style_overrides(source)
      else
        {}
      end
    end
  end

  def cached_presentation_metadata
    return unless has_attribute?(:presentation_card_preview)

    @cached_presentation_metadata ||= JSON.parse(
      self[:presentation_card_preview].presence || "{}",
      symbolize_names: true
    )
  rescue JSON::ParserError, TypeError
    {}
  end

  def cached_document_link_tokens_omitted?
    cached_presentation_metadata&.fetch(:document_link_tokens_omitted, false) == true
  end

  def workspace_style_defaults
    return @workspace_style_defaults if @workspace_style_defaults

    current_workspace = workspace || Workspace.default
    @workspace_style_defaults = { theme: current_workspace.default_theme, typography: current_workspace.default_typography }
  end

  def metadata_source_for(value)
    Source::Document.renderer_metadata_source(value)
  end

  def build_presentation_card_preview(structure, metadata, source_within_renderer_limit)
    first_slide = structure[:slides].first if presentation? && source_within_renderer_limit
    if first_slide
      blocks = Array(first_slide[:blocks])
      markdown_bytes = blocks.sum { |block| block[:markdown].to_s.bytesize }
      first_slide = nil if blocks.length > MAX_LINEAGE_PREVIEW_BLOCKS || markdown_bytes > MAX_LINEAGE_PREVIEW_MARKDOWN_BYTES
    end
    lineage_card_html = metadata[:lineageCardHtml].to_s
    # The outer lineage wrapper receives current workspace styles at render
    # time. Keep this derived fragment structural so a workspace settings
    # change does not require rendering every presentation again.
    lineage_card_html = lineage_card_html.sub(/\A(<div class=")([^"]*)(")/) do
      prefix, classes, suffix = Regexp.last_match.captures
      wrapper_classes = classes.split.reject do |class_name|
        class_name.match?(/\A(?:slides-theme|slides-typography|slides-presentation|work-theme|work-typography)-[a-z0-9-]+\z/)
      end
      "#{prefix}#{wrapper_classes.join(" ")}#{suffix}"
    end
    lineage_card_html = lineage_card_html.gsub(WorkAssets::PREVIEW_WORK_ID_PLACEHOLDER, id.to_s) if id.present?
    preview = {
      slide: first_slide,
      lineage_card_html: lineage_card_html,
      margin_settings: structure[:marginSettings],
      style_overrides: metadata[:styleOverrides],
      resolved_theme: metadata[:resolvedTheme],
      resolved_typography: metadata[:resolvedTypography],
      presentation_theme: metadata[:presentationTheme],
      document_link_tokens_omitted: @document_link_tokens_omitted || metadata[:documentLinkTokensOmitted] == true
    }
    serialized = JSON.generate(preview)
    if serialized.bytesize > MAX_LINEAGE_PREVIEW_BYTES
      preview[:slide] = nil
      preview[:lineage_card_html] = ""
      serialized = JSON.generate(preview)
    end
    serialized
  end

  def materialize_lineage_card_media_path
    return unless presentation? && id.present?

    preview = JSON.parse(self[:presentation_card_preview].presence || "{}")
    html = preview["lineage_card_html"].to_s
    return unless html.include?(WorkAssets::PREVIEW_WORK_ID_PLACEHOLDER)

    preview["lineage_card_html"] = html.gsub(WorkAssets::PREVIEW_WORK_ID_PLACEHOLDER, id.to_s)
    update_columns(presentation_card_preview: JSON.generate(preview))
    @cached_presentation_metadata = nil
  rescue JSON::ParserError, TypeError
    nil
  end

  def normalize_source
    self.source = source.to_s
  end

  def ensure_created_at
    self.created_at ||= Time.current
  end

  def ensure_workspace
    self.workspace ||= Workspace.default
  end

  def ensure_work_type
    self.kind = expected_work_type if kind.blank? && expected_work_type.present?
    self.kind ||= "presentation"
  end

  def expected_work_type
    self.class.const_defined?(:WORK_TYPE, false) ? self.class::WORK_TYPE : nil
  end

  def work_type_matches_model
    return if expected_work_type.blank? || kind == expected_work_type

    errors.add(:kind, "must be #{expected_work_type} for this work type")
  end

  def source_within_storage_limit
    return if source.to_s.bytesize <= MAX_SOURCE_BYTES

    errors.add(:source, "exceeds the 50 MiB source limit")
  end

  def derive_title
    self.title = Source::Document.normalize_folder_name(
      Source::Document.extract_first_h1(source.to_s),
      fallback: default_title
    )
  end

  def ensure_kind_details
    if document?
      portable_key = Source::Document.portable_document_link_metadata(source)[:document_key]
      DocumentDetail.create!(work: self, document_key: portable_key.presence || SecureRandom.uuid)
    else
      PresentationDetail.create!(work: self, settings: {}, sample_id: sample_id)
    end
  end

  def create_initial_revision
    reason = initial_revision_reason
    revision = work_revisions.create!(
      workspace: workspace,
      source: source.to_s,
      source_digest: draft_digest,
      reason: reason,
      status: WorkRevision::STATUSES.include?(reason) ? reason : "checkpoint",
      metadata: initial_revision_metadata
    )
    update_columns(latest_checkpoint_id: revision.id, updated_at: updated_at)
  end

  def persist_pending_lineage
    return unless presentation? && respond_to?(:pending_lineage_parent, true)
    return unless pending_lineage_parent

    PresentationLineageEdge.create!(
      parent_work: pending_lineage_parent,
      child_work: self,
      origin_revision: if respond_to?(:pending_lineage_origin_revision, true)
        pending_lineage_origin_revision || latest_checkpoint
      else
        latest_checkpoint
      end,
      fork_type: pending_lineage_type,
      parent_title_snapshot: pending_lineage_parent.title,
      origin_source_snapshot: if respond_to?(:pending_lineage_origin_revision, true)
        (pending_lineage_origin_revision || latest_checkpoint)&.source
      else
        latest_checkpoint&.source
      end
    )
  end

  def record_document_alias
    return unless document? && workspace && title.present?

    DocumentAlias.find_or_create_by!(workspace: workspace, work: self, alias_name: title)
  end

  def clear_published_release_reference
    update_columns(published_release_id: nil) if published_release_id.present?
  end

  def search_source_changed?
    new_record? || will_save_change_to_source? || will_save_change_to_title? || will_save_change_to_kind?
  end

  def persisted_document_title_changed?
    persisted? && document? && will_save_change_to_title?
  end

  def preview_source_changed?
    new_record? || will_save_change_to_source? || will_save_change_to_kind?
  end

  def search_index_changed?
    saved_change_to_search_title? || saved_change_to_search_aliases? ||
      saved_change_to_search_headings? || saved_change_to_search_content? ||
      saved_change_to_workspace_id?
  end

  def sync_search_short_grams(fields = search_changed_fields)
    fields = fields | %w[search_headings search_content] if saved_change_to_source?
    fields |= ["search_aliases"] if saved_change_to_search_aliases_raw?
    sync_search_short_grams_for(fields)
  end

  def sync_search_short_grams_for(fields)
    return unless persisted? && Work.connection.adapter_name == "PostgreSQL" &&
      has_attribute?(:search_short_gram_overflow_mask) &&
      Work.connection.data_source_exists?("work_search_short_grams")

    return if fields.empty? && !saved_change_to_workspace_id?

    WorkSearchShortGram.where(work_id: id).update_all(workspace_id: workspace_id) if saved_change_to_workspace_id?
    overflow_mask = self[:search_short_gram_overflow_mask].to_i
    fields.uniq.each do |field|
      WorkSearchShortGram.where(work_id: id, field: field).delete_all
      field_bit = 1 << WorkSearchShortGrams::FIELDS.fetch(field)
      full_overflow_fields = if (self[:search_overflow_mask].to_i & field_bit).positive?
        { field => full_search_overflow_field(field) }
      else
        {}
      end
      field_mask = WorkSearchShortGrams.insert_for_work!(
        work_id: id,
        workspace_id: workspace_id,
        fields: { field => self[field].to_s },
        full_overflow_fields:
      )
      overflow_mask = (overflow_mask & ~field_bit) | (field_mask & field_bit)
    end
    updated = Work.where(id: id, lock_version: lock_version).update_all(
      search_short_gram_overflow_mask: overflow_mask,
      lock_version: lock_version
    )
    self[:search_short_gram_overflow_mask] = overflow_mask if updated == 1
  end

  def full_search_overflow_field(field)
    case field
    when "search_title"
      @materialized_search_title || project_search_markdown_values([title]).first.to_s
    when "search_aliases"
      document? ? ([@materialized_search_title || project_search_markdown_values([title]).first.to_s] + Array(JSON.parse(self[:search_aliases_raw].presence || "[]"))).join(" ") : ""
    when "search_headings"
      self[:search_headings_raw].to_s
    when "search_content"
      @materialized_search_content || source.to_s
    end
  end

  def sync_search_overflow_chunks
    if saved_change_to_source? || saved_change_to_kind?
      WorkSearchOverflowChunk.replace_for_work!(
        work_id: id,
        lock_version: lock_version,
        overflow_mask: self[:search_overflow_mask],
        source: source,
        headings: self[:search_headings_raw]
      )
    else
      # lock_version identifies a coherent set of derived chunks. Other Work
      # updates carry forward only rows from the exact previous generation.
      # An out-of-band source writer leaves older rows unreachable rather than
      # accidentally promoting them as current.
      previous_lock_version = saved_change_to_lock_version&.first
      WorkSearchOverflowChunk.where(work_id: id, lock_version: previous_lock_version)
        .update_all(lock_version: lock_version) if previous_lock_version
    end
  end

  def search_overflow_chunks_need_sync?
    Work.connection.adapter_name == "PostgreSQL" &&
      (saved_change_to_source? || saved_change_to_kind? || saved_change_to_lock_version?)
  end

  def materialize_search_fields
    lock_current_search_alias_snapshot if persisted? && has_attribute?(:search_alias_version)
    previous_search_aliases_raw = self[:search_aliases_raw]

    source_metadata_changed = new_record? || will_save_change_to_source? || will_save_change_to_kind?
    raw_headings = if source_metadata_changed
      raise "shared search headings were not materialized" unless @materialized_search_source == source.to_s

      @materialized_search_headings.to_s
    else
      self[:search_headings_raw].to_s
    end
    raw_aliases = if source_metadata_changed
      raise "shared search aliases were not materialized" unless @materialized_search_source == source.to_s

      (Array(@materialized_search_aliases) + document_aliases.order(:created_at, :id).pluck(:alias_name)).map(&:to_s).map(&:strip).reject(&:blank?).uniq
    else
      aliases = JSON.parse(self[:search_aliases_raw].presence || "[]")
      if document? && will_save_change_to_title?
        aliases = (aliases + document_aliases.order(:created_at, :id).pluck(:alias_name))
          .map(&:to_s).map(&:strip).reject(&:blank?).uniq
      end
      aliases
    end
    visible_values = project_search_markdown_values([title] + (document? ? raw_aliases : []))
    @materialized_search_title = visible_values.shift.to_s
    raw_aliases = visible_values.map(&:strip).reject(&:blank?).uniq if document?
    self.search_title, title_overflow = WorkSearchText.normalize_with_limit(@materialized_search_title)
    self.search_title_display = @materialized_search_title if has_attribute?(:search_title_display)
    self.search_sort_title = WorkSearchText.lowercase_unicode(@materialized_search_title)
    if source_metadata_changed
      self.search_headings, headings_overflow = WorkSearchText.normalize_with_limit(raw_headings)
      self.search_headings_raw = raw_headings
      self.search_headings_bytes = raw_headings.to_s.bytesize if has_attribute?(:search_headings_bytes)
      self.search_heading_offsets = headings_overflow ? "[]" : WorkSearchText.source_offsets(raw_headings)
      removed_ranges = Array(@materialized_search_comment_ranges)
      projection_complete = @materialized_search_comment_projection_complete != false
      @materialized_search_content = projection_complete ? source_without_removed_ranges(source.to_s, removed_ranges) : ""
      self.search_content, content_overflow = WorkSearchText.normalize_with_limit(@materialized_search_content)
      self.search_offsets = content_overflow ? "[]" :
        (projection_complete ? WorkSearchText.source_offsets_with_removed_ranges(@materialized_search_content, removed_ranges) : "[]")
      self.search_source_bytes = source.to_s.bytesize if has_attribute?(:search_source_bytes)
      self.search_source_removed_ranges = JSON.generate(projection_complete ? removed_ranges : []) if has_attribute?(:search_source_removed_ranges)
      self.search_comment_projection_complete = projection_complete if has_attribute?(:search_comment_projection_complete)
    else
      current_overflow = self[:search_overflow_mask].to_i
      headings_overflow = (current_overflow & 4).positive?
      content_overflow = (current_overflow & 8).positive?
    end
    self.search_aliases_raw = JSON.generate(document? ? raw_aliases : [])
    if persisted? && previous_search_aliases_raw.to_s != self[:search_aliases_raw].to_s
      self.search_alias_version = self[:search_alias_version].to_i + 1
    end
    aliases = document? ? ([@materialized_search_title] + raw_aliases).join(" ") : ""
    self.search_aliases, aliases_overflow = WorkSearchText.normalize_with_limit(aliases)
    self.search_overflow_mask = (title_overflow ? 1 : 0) | (aliases_overflow ? 2 : 0) |
      (headings_overflow ? 4 : 0) | (content_overflow ? 8 : 0)
  end

  def materialize_preview_metadata
    @document_link_tokens_omitted = false
    source_within_renderer_limit = source.to_s.bytesize <= Source::JavascriptRenderer::MAX_RENDER_BYTES
    renderer_source = source_within_renderer_limit ? source.to_s : metadata_source_for(source.to_s)
    defaults = workspace_style_defaults
    metadata = Source::JavascriptRenderer.work_metadata(
      renderer_source,
      source_name: title.to_s,
      mode: kind.to_s,
      default_theme: defaults[:theme],
      default_typography: defaults[:typography],
      media_base_url: WorkAssets.asset_base_path(self)
    )
    @materialized_search_source = source.to_s
    @materialized_search_comment_projection_complete = if source_within_renderer_limit
      metadata[:searchCommentProjectionComplete] != false
    else
      !source.to_s.include?("<!--")
    end
    @materialized_search_headings = search_headings_for_materialization(
      source.to_s,
      source_within_renderer_limit,
      metadata.fetch(:searchHeadings)
    )
    @materialized_search_headings = "" unless @materialized_search_comment_projection_complete
    @materialized_search_comment_ranges = @materialized_search_comment_projection_complete ? Array(metadata[:searchSourceRemovedRanges]) : []
    @materialized_search_aliases = if !@materialized_search_comment_projection_complete
      []
    elsif source_within_renderer_limit
      Array(metadata.fetch(:searchAliases))
    else
      Source::Document.portable_document_link_metadata(source.to_s)[:aliases]
    end
    structure = metadata.fetch(:structure)
    warnings = Array(structure[:warnings])
    tokens = if document? && source_within_renderer_limit && !metadata[:documentLinkTokensOmitted]
      DocumentLinks::Parser.from_renderer_tokens(source, metadata.fetch(:documentLinkTokens))
        .map { |token| { title: token.title, start: token.start, end: token.end } }
    elsif document?
      fallback_document_link_tokens
    else
      []
    end
    self.preview_warnings = JSON.generate(warnings)
    self.document_link_tokens = JSON.generate(tokens)
    self.presentation_card_preview = build_presentation_card_preview(structure, metadata, source_within_renderer_limit)
    self.derived_metadata_version = 1
  rescue StandardError => error
    # Derived metadata must not make saving authoritative Markdown depend on
    # the optional renderer runtime. Store an empty current snapshot so readers
    # neither reuse stale links nor retry a failing renderer for every view.
    Rails.logger.warn("Could not refresh derived metadata for Work #{id || 'new'}: #{error.class}: #{error.message}")
    @materialized_search_source = source.to_s
    @materialized_search_comment_projection_complete = !source.to_s.include?("<!--")
    @materialized_search_headings = begin
      if !@materialized_search_comment_projection_complete
        ""
      elsif source_within_renderer_limit
        Source::JavascriptRenderer.search_headings(source.to_s, mode: kind.to_s)
      else
        WorkSearchText.search_headings(source.to_s)
      end
    rescue StandardError
      ""
    end
    @materialized_search_aliases = begin
      @materialized_search_comment_projection_complete ? Source::Document.portable_document_link_metadata(source.to_s)[:aliases] : []
    rescue StandardError
      []
    end
    @materialized_search_comment_ranges = []
    link_tokens = fallback_document_link_tokens
    clear_materialized_preview_metadata
    self.document_link_tokens = JSON.generate(link_tokens)
    self.presentation_card_preview = JSON.generate(
      style_overrides: { theme: nil, typography: nil },
      document_link_tokens_omitted: @document_link_tokens_omitted
    )
  end

  def search_headings_for_materialization(source, source_within_renderer_limit, renderer_headings)
    return renderer_headings.to_s if source_within_renderer_limit

    WorkSearchText.search_headings(source)
  end

  def project_search_markdown_values(values)
    Source::JavascriptRenderer.omit_markdown_comments_many(Array(values).map(&:to_s))
  rescue StandardError => error
    Rails.logger.warn("Could not project Markdown search metadata for Work #{id || 'new'}: #{error.class}: #{error.message}")
    Array(values).map do |value|
      text = value.to_s
      text.include?("<!--") ? "" : text
    end
  end

  def source_without_removed_ranges(value, ranges)
    return value if ranges.empty?

    parts = []
    cursor = 0
    ranges.each do |range|
      from = (range[:from] || range["from"]).to_i
      to = (range[:to] || range["to"]).to_i
      next if from < cursor || to <= from

      parts << value[cursor...from].to_s
      cursor = [to, value.length].min
    end
    parts << value[cursor..].to_s
    parts.join
  end

  def refresh_search_vectors(fields = search_changed_fields)
    return unless persisted? && Work.connection.adapter_name == "PostgreSQL"

    assignments = fields.uniq.filter_map do |field|
      next unless WorkSearchShortGrams::FIELDS.key?(field)

      "#{field}_vector = #{WorkSearchText.postgres_tsvector_expression(field)}"
    end
    return if assignments.empty?

    Work.where(id: id).update_all(assignments.join(", "))
  end

  def search_changed_fields
    fields = []
    fields << "search_title" if saved_change_to_search_title?
    fields << "search_aliases" if saved_change_to_search_aliases?
    fields << "search_headings" if saved_change_to_search_headings?
    fields << "search_content" if saved_change_to_search_content?
    fields
  end

  def lock_current_search_alias_snapshot
    snapshot = Work.unscoped.where(id: id).lock
      .pick(:search_aliases_raw, :search_alias_version)
    return unless snapshot

    self[:search_aliases_raw], self[:search_alias_version] = snapshot
  end

  def sync_document_links
    return unless persisted?

    DocumentLink.where(source_work_id: id).delete_all
    return unless document?

    if cached_document_link_tokens_omitted?
      rows = []
      DocumentLinks::Parser.each_streaming(source) do |link|
        target = DocumentLinks::Parser.target_token(link.title)
        next if target.empty?

        rows << {
          source_work_id: id,
          workspace_id: workspace_id,
          target_token: target,
          link_title: link.title,
          start_offset: link.start,
          end_offset: link.end,
          target_token_digest: Digest::SHA256.hexdigest(target)
        }
        if rows.length >= 1_000
          DocumentLink.insert_all(rows)
          rows.clear
        end
      end
      DocumentLink.insert_all(rows) if rows.any?
      return
    end

    rows = cached_document_link_tokens.filter_map do |token|
      link_title = token["title"].to_s
      target = DocumentLinks::Parser.target_token(link_title)
      next if target.empty?

      {
        source_work_id: id,
        workspace_id: workspace_id,
        target_token: target,
        link_title: link_title,
        start_offset: token.fetch("start").to_i,
        end_offset: token.fetch("end").to_i,
        target_token_digest: Digest::SHA256.hexdigest(target)
      }
    end
    DocumentLink.insert_all(rows) if rows.any?
  end

  def document_links_changed?
    saved_change_to_source? || saved_change_to_kind? || saved_change_to_workspace_id? ||
      saved_change_to_document_link_tokens?
  end

  def clear_materialized_preview_metadata
    self.preview_warnings = "[]"
    self.document_link_tokens = "[]"
    self.presentation_card_preview = "{}"
    # Version 1 means the cache describes this source under the current
    # derivation rules, including a deliberate empty result when the renderer
    # cannot process the source.
    self.derived_metadata_version = 1
  end

  def fallback_document_link_tokens
    return [] unless document?

    tokens = []
    DocumentLinks::Parser.each_streaming(source) do |token|
      if tokens.length >= 10_000
        @document_link_tokens_omitted = true
        return []
      end
      tokens << { title: token.title, start: token.start, end: token.end }
    end
    tokens
  rescue StandardError => error
    Rails.logger.warn("Could not refresh document links for Work #{id || 'new'}: #{error.class}: #{error.message}")
    []
  end

  def clear_derived_source_caches
    @style_overrides = nil
    @reader_preview_document = nil
    @preview_warnings = nil
    @cached_presentation_metadata = nil
    @workspace_style_defaults = nil
    @resolved_outgoing_tokens = nil
  end
end
