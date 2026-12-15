class HostApiController < ApplicationController
  MAX_PREVIEW_CHARS = 65_536

  before_action :set_work, only: %i[show update rename destroy media_index media_destroy]

  # JSON surface for the Phase 01 host/client contract conformance suite.
  # Every action reuses an existing model/service path; no new product
  # behavior is introduced here.

  def index
    works = Work.select(:id, :workspace_id, :title, :kind, :updated_at, :lock_version, :preview_warnings)
      .where(workspace: host_workspace)
    if params[:kind].present?
      return invalid_work_kind unless Work::WORK_TYPES.include?(params[:kind])

      works = works.where(kind: params[:kind])
    end
    render json: works.recent_first.map { |work| work_summary(work) }
  end

  def create
    kind = params.require(:kind)
    klass = case kind
    when "document" then Document
    when "presentation" then Presentation
    else return invalid_work_kind
    end
    title = params.require(:title).to_s
    work = klass.new(workspace: host_workspace, title: title)
    # New Works start with visible source metadata showing the workspace
    # theme default, matching available_default_source on the HTML flow.
    work.source = params[:text].presence || "---\ntheme: #{host_workspace.default_theme}\n---\n# #{title}\n"
    if work.save
      render json: work_snapshot(work), status: :created
    else
      render json: { error: work.errors.full_messages.to_sentence }, status: :unprocessable_content
    end
  end

  def show
    render json: work_snapshot(@work)
  end

  def preview
    work_id = host_workspace.works.where(id: params[:id]).select(:id).pick(:id)
    return head :not_found unless work_id

    source = Work.unscoped.where(id: work_id)
      .pick(Arel.sql("substr(source, 1, #{MAX_PREVIEW_CHARS})"))
    render json: { text: source.to_s }
  end

  def update
    result = Drafts::Save.call(
      @work,
      source: params.require(:text).to_s,
      revision_token: params[:baseline_revision].to_s
    )
    if result.success?
      render json: work_snapshot(result.work)
    elsif result.conflict?
      render json: { current: work_snapshot(result.work) }, status: :conflict
    else
      render json: { error: result.errors.to_sentence }, status: :unprocessable_content
    end
  end

  def rename
    title = params.require(:title).to_s
    if @work.document?
      source = Source::Document.replace_first_h1(@work.source, title)
      saved = @work.update(title: title, source: source)
    else
      saved = @work.update(title: title)
    end
    if saved
      render json: work_summary(@work)
    else
      render json: { error: @work.errors.full_messages.to_sentence }, status: :unprocessable_content
    end
  end

  def destroy
    orphan_ids = @work.presentation? ? PresentationLineageEdge.where(parent_work_id: @work.id).pluck(:child_work_id) : []
    @work.destroy!
    notes = Presentation.where(id: orphan_ids).filter_map do |orphan|
      note = orphan.library_card_note
      [orphan.id.to_s, note] if note
    end.to_h
    render json: { card_notes: notes }
  end

  def media_index
    render json: @work.assets.map { |asset| media_entry(asset) }
  end

  def media_destroy
    blob = @work.assets.blobs.find { |candidate| WorkAssets.digest(candidate) == params.require(:digest) }
    return head :not_found unless blob

    @work.assets.find_by(blob_id: blob.id)&.purge
    render json: { removed: true }
  end

  def settings_show
    render json: product_settings
  end

  def settings_update
    patch = params.permit(:theme, :typography).to_h.symbolize_keys
    workspace = host_workspace
    workspace.update_style_defaults(
      theme: patch.fetch(:theme, workspace.default_theme),
      typography: patch.fetch(:typography, workspace.default_typography)
    )
    render json: product_settings
  rescue ActiveRecord::RecordInvalid
    render json: { error: "Choose a valid workspace appearance." }, status: :unprocessable_content
  end

  def imports_create
    upload = params.require(:package)
    work = WorkPackage::Importer.call(upload, workspace: host_workspace)
    render json: work_summary(work), status: :created
  rescue WorkPackage::ImportConflict => error
    render json: { error: error.message }, status: :conflict
  rescue WorkPackage::InvalidPackage
    render json: { error: "This work package is invalid or exceeds import limits." }, status: :unprocessable_content
  end

  private

  def invalid_work_kind
    render json: { error: "Choose a valid work kind." }, status: :unprocessable_content
  end

  def host_workspace
    identifier = params[:workspace_id].to_s
    if identifier.blank? || identifier == "default"
      Workspace.default
    else
      Workspace.find(identifier)
    end
  end

  def set_work
    @work = host_workspace.works.find(params[:id])
  end

  def work_summary(work)
    {
      id: work.id.to_s,
      workspace_id: work.workspace_id.to_s,
      title: work.title,
      kind: work.kind,
      updated_at: work.updated_at.iso8601(3),
      preview_version: work.lock_version.to_s,
      warnings: work.cached_preview_warnings
    }
  end

  def work_snapshot(work)
    work_summary(work).merge(
      text: work.source.to_s,
      baseline: { revision: work.revision_token }
    )
  end

  def media_entry(asset)
    blob = asset.blob
    {
      digest: WorkAssets.digest(blob),
      name: blob.filename.to_s,
      mime_type: WorkAssets.safe_content_type(blob.content_type),
      size: blob.byte_size
    }
  end

  def product_settings
    workspace = host_workspace
    { theme: workspace.default_theme, typography: workspace.default_typography }
  end
end
