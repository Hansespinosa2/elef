module ApplicationHelper
  def work_type_label(work)
    work.document? ? "Document" : "Presentation"
  end

  def work_edit_path(work)
    work.document? ? edit_document_path(work) : edit_presentation_path(work)
  end

  def work_show_path(work)
    work.document? ? document_path(work) : presentation_path(work)
  end

  def work_preview_path(work)
    work.document? ? preview_document_path(work) : preview_presentation_path(work)
  end

  def work_preview_collection_path(work)
    work.document? ? preview_documents_path : preview_presentations_path
  end

  def work_rename_path(work)
    work.document? ? rename_document_path(work) : rename_presentation_path(work)
  end

  def work_delete_path(work)
    work.document? ? document_path(work) : presentation_path(work)
  end

  def work_new_path(work_type)
    work_type == "document" ? new_document_path : new_presentation_path
  end

  def work_start_path(work_type)
    work_type == "document" ? start_documents_path : start_presentations_path
  end

  def work_param_key(work)
    work.document? ? "document" : "presentation"
  end

  def pptx_library_path
    "#{client_base_path}/vendor/pptxgen.bundle.js"
  end

  # Deployment prefix for the client shell ("" at the domain root). The web
  # host serves nothing else the JS builds itself: path helpers already carry
  # the script name, so only the Stimulus data value needs this.
  def client_base_path
    script_name = request.script_name.presence || Rails.application.config.relative_url_root
    script_name.to_s.chomp("/")
  end

  def work_dom_id(work)
    "#{work.document? ? "document" : "presentation"}_#{work.id}"
  end

  def document_link_titles(workspace: Workspace.default)
    titles = Document.where(workspace: workspace || Workspace.default).order(:title).pluck(:title)
    Source::JavascriptRenderer.linkable_document_titles(titles)
  end

  def shared_editor_projection(
    work,
    source: work.source.to_s,
    title: work.title
  )
    source_is_limited = source.to_s.bytesize > Source::JavascriptRenderer::MAX_RENDER_BYTES
    projected_source = if source_is_limited
      source.to_s.byteslice(0, [Work::MAX_READER_PREVIEW_BYTES, Source::JavascriptRenderer::MAX_RENDER_BYTES].min).to_s.scrub
    else
      source
    end
    workspace = work.workspace || Workspace.default
    documents = Document.where(workspace: workspace)
      .includes(:document_detail, :document_aliases)
      .order(:title)
      .to_a
    linkable_titles = Source::JavascriptRenderer.linkable_document_titles(
      documents.flat_map { |document| [document.title, *document.document_aliases.map(&:alias_name)] }
    ).to_h { |value| [value, true] }
    document_nodes = documents.map do |document|
      {
        id: document.id.to_s,
        title: document.title,
        documentKey: document.document_key,
        aliases: document.document_aliases
          .map(&:alias_name)
          .select { |name| linkable_titles.key?(name) },
        href: document_path(document)
      }
    end
    document_nodes.select! { |node| linkable_titles.key?(node[:title]) }

    margin_settings = if work.presentation?
      margin = work.reader_preview_document.margin_settings
      { section: margin.section, subsection: margin.subsection, footnote: margin.footnote, slide_count: margin.slide_count }
    else
      {}
    end

    Source::JavascriptRenderer.editor_preview(
      projected_source,
      kind: work.document? ? "document" : "presentation",
      title: title,
      work_id: work.id,
      media_resolver: WorkAssets.resolver_for(work),
      document_nodes: document_nodes,
      style: { theme: work.theme, typography: work.typography },
      margin_settings: margin_settings,
      allow_remote_media: true
    ).tap do |projection|
      if source_is_limited
        projection[:warnings] = Array(projection[:warnings]) + [
          "This Work exceeds the 50 MiB source limit. The editor uses source mode; reduce the source below the limit before saving source changes."
        ]
      end
    end
  end

  def snippet_category_label(category)
    category == "Elef DSL" ? "Elef directives" : category
  end

end
