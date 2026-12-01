class Presentation < Work
  WORK_TYPE = "presentation".freeze
  DEFAULT_SOURCE = <<~MARKDOWN.chomp.freeze
    :::align{middle center}
    # Untitled Document

    :::align {center}
    Start writing Markdown here.
  MARKDOWN
  FORK_TYPES = PresentationLineageEdge::FORK_TYPES

  # New Works start with visible source metadata showing only the workspace
  # theme default. The body stays in DEFAULT_SOURCE; the value is read from
  # the workspace so a changed default flows into new sources.
  def self.available_default_source(workspace: Workspace.default)
    resolved = workspace || Workspace.default
    "---\ntheme: #{resolved.default_theme}\n---\n#{DEFAULT_SOURCE}"
  end

  default_scope { where(kind: WORK_TYPE) }

  has_one :lineage_edge,
    class_name: "PresentationLineageEdge",
    foreign_key: :child_work_id,
    dependent: :destroy

  scope :with_sample_id, ->(sample_id) { joins(:presentation_detail).where(presentation_details: { sample_id: sample_id }) }
  scope :root_lineage, -> { left_joins(:lineage_edge).where(presentation_lineage_edges: { parent_work_id: nil }) }
  scope :with_parent_id, ->(parent_id) { joins(:lineage_edge).where(presentation_lineage_edges: { parent_work_id: parent_id }) }
  scope :with_fork_type, ->(fork_type) { joins(:lineage_edge).where(presentation_lineage_edges: { fork_type: fork_type }) }

  validate :cannot_fork_from_itself
  validate :fork_type_is_supported

  after_save :sync_sample_id_to_detail
  after_commit :sync_storage_folder, on: %i[create update]
  after_commit :remove_storage_folder, on: :destroy

  def sync_storage_folder
    Presentations::FolderSync.sync!(self)
  end

  def remove_storage_folder
    Presentations::FolderSync.remove!(self)
  end

  def storage_dir
    Presentations::FolderSync.presentation_dir(self)
  end

  def last_published_at
    published_release&.published_at
  end

  def sample_id
    return @sample_id if instance_variable_defined?(:@sample_id)

    self[:sample_id] || presentation_detail&.sample_id
  end

  def sample_id=(value)
    @sample_id = value
    self[:sample_id] = value if has_attribute?(:sample_id)
  end

  def parent
    return @pending_lineage_parent if !persisted? && defined?(@pending_lineage_parent)

    parent_work_id = lineage_edge&.parent_work_id
    parent_work_id && Presentation.find_by(id: parent_work_id)
  end

  def parent=(work)
    @pending_lineage_parent = work
  end

  def parent_id
    parent&.id
  end

  def children
    Presentation.where(id: PresentationLineageEdge.where(parent_work_id: id).select(:child_work_id))
  end

  def reload(*)
    remove_instance_variable(:@sample_id) if instance_variable_defined?(:@sample_id)
    super
  end

  def fork_type
    return @pending_fork_type if !persisted? && @pending_fork_type

    lineage_edge&.fork_type || @pending_fork_type
  end

  def fork_type=(value)
    @pending_fork_type = value
  end

  def fork_source
    edge = lineage_edge
    edge&.origin_source_snapshot.presence || edge&.origin_revision&.source
  end

  def fork_parent_title
    lineage_edge&.parent_title_snapshot || lineage_edge&.parent_work&.title
  end

  # Card note for library listings, shared by the shell page and the host
  # API delete response so orphaned forks read identically everywhere.
  def library_card_note
    if parent
      "Forked from #{parent.title} · #{fork_type}"
    elsif fork_parent_title.present?
      "Parent no longer available · #{fork_type}"
    end
  end

  def forked?
    parent_id.present? || @pending_lineage_parent.present?
  end

  def continuation?
    fork_type == "continuation"
  end

  def inspiration?
    fork_type == "inspiration"
  end

  def fork_as(type)
    type = type.to_s
    raise ArgumentError, "Unsupported fork type" unless FORK_TYPES.include?(type)
    raise ArgumentError, "Cannot fork a presentation from itself" if persisted? && id == parent_id

    origin_revision = ensure_fork_origin_revision
    suffix = " (#{type.capitalize})"
    child = self.class.new(
      title: "#{title.truncate(120 - suffix.length)}#{suffix}",
      source: origin_revision.source,
      workspace: workspace
    )
    child.parent = self
    child.fork_type = type
    child.set_initial_revision_metadata(
      reason: "fork-origin",
      metadata: { parent_work_id: id, origin_revision_id: origin_revision.id, fork_type: type }
    )
    child.send(:set_pending_lineage_origin_revision, origin_revision)
    child
  end

  def pending_lineage_parent
    @pending_lineage_parent
  end

  def pending_lineage_type
    @pending_fork_type || "continuation"
  end

  def pending_lineage_origin_revision
    @pending_lineage_origin_revision
  end

  private

  def sync_sample_id_to_detail
    value = sample_id
    detail = presentation_detail
    return unless detail

    detail.update!(sample_id: value) if detail.sample_id != value
  ensure
    remove_instance_variable(:@sample_id) if instance_variable_defined?(:@sample_id)
  end

  def set_pending_lineage_origin_revision(revision)
    @pending_lineage_origin_revision = revision
  end

  def ensure_fork_origin_revision
    return latest_checkpoint if latest_checkpoint && latest_checkpoint.source == source

    revision = work_revisions.create!(
      workspace: workspace,
      parent_revision: latest_checkpoint,
      source: source.to_s,
      source_digest: draft_digest,
      reason: "checkpoint",
      status: "checkpoint"
    )
    update_columns(latest_checkpoint_id: revision.id)
    revision
  end

  def cannot_fork_from_itself
    errors.add(:parent, "cannot be itself") if @pending_lineage_parent == self
  end

  def fork_type_is_supported
    return if fork_type.blank? || FORK_TYPES.include?(fork_type)

    errors.add(:fork_type, "is not supported")
  end
end
