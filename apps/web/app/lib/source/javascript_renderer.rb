module Source
  module JavascriptRenderer
    BUNDLE_PATH = Rails.root.join("../../packages/editor-runtime/dist/composed_renderer.js").freeze
    MAX_RENDER_BYTES = 50 * 1024 * 1024
    MAX_MEDIA_REFERENCES = 10_000
    CONTEXT_TIMEOUT_MS = 4_000
    CONTEXT_MAX_MEMORY = 256_000_000
    MAX_COMMENT_PROJECTION_BATCH_BYTES = CONTEXT_MAX_MEMORY / 8
    CONTEXT_KEY = :elef_javascript_renderer_context
    CONTEXT_PID_KEY = :elef_javascript_renderer_context_pid

    module_function

    def document_graph(documents)
      entries = Array(documents)
      entries.each { |document| checked_source(document[:source] || document["source"]) if document.respond_to?(:[]) }
      call_renderer("ElefRenderer.buildDocumentGraph", entries).deep_symbolize_keys
    end

    def rewrite_document_link_title(source, old_title, new_title)
      call_renderer("ElefRenderer.rewriteDocumentLinkTitle", checked_source(source), old_title.to_s, new_title.to_s)
    end

    def omit_markdown_comments_many(sources)
      markdown_sources = Array(sources).map { |source| checked_source(source) }
      indexes = markdown_sources.each_index.select { |index| markdown_sources[index].include?("<!--") }
      return markdown_sources if indexes.empty?

      each_comment_projection_batch(indexes, markdown_sources) do |batch|
        projected = call_renderer(
          "ElefRenderer.omitMarkdownCommentsMany",
          batch.map { |index| markdown_sources[index] }
        )
        batch.each_with_index { |index, position| markdown_sources[index] = projected[position] }
      end
      markdown_sources
    end

    def each_comment_projection_batch(indexes, sources, max_bytes: MAX_COMMENT_PROJECTION_BATCH_BYTES)
      batch = []
      batch_bytes = 0
      indexes.each do |index|
        source_bytes = sources[index].bytesize
        if !batch.empty? && batch_bytes + source_bytes > max_bytes
          yield batch
          batch = []
          batch_bytes = 0
        end
        batch << index
        batch_bytes += source_bytes
        if source_bytes > max_bytes
          yield batch
          batch = []
          batch_bytes = 0
        end
      end
      yield batch unless batch.empty?
    end
    private_class_method :each_comment_projection_batch

    def document_link_tokens(source)
      call_renderer("ElefRenderer.extractDocumentLinkTokens", checked_source(source))
        .map(&:deep_symbolize_keys)
    end

    def resolve_art_bindings(source)
      call_renderer("ElefRenderer.resolveArtBindings", checked_source(source)).deep_symbolize_keys
    end

    def linkable_document_titles(titles)
      call_renderer("ElefRenderer.linkableDocumentTitles", Array(titles).map(&:to_s))
    end

    def render(markdown, media_resolver: nil, document_nodes: [], allow_remote_media: true, bare: false, static_python_fence_lines: [], projected: false)
      source = checked_source(markdown)
      media_map = resolved_media(source, media_resolver, projected: projected)
      call_renderer(
        if projected
          bare ? "ElefRenderer.renderProjectedMarkdownBlockBare" : "ElefRenderer.renderProjectedMarkdownBlock"
        else
          bare ? "ElefRenderer.renderMarkdownBlockBare" : "ElefRenderer.renderMarkdownBlock"
        end,
        source,
        {
          mediaMap: media_map,
          allowRemoteMedia: allow_remote_media,
          documentNodes: document_nodes,
          staticPythonFenceLines: Array(static_python_fence_lines).map(&:to_i)
        }
      )
    end

    def render_art_block(markdown, horizontal: false, host_mode: "flowing", media_resolver: nil, document_nodes: [], allow_remote_media: true, static_python_fence_lines: [], projected: false)
      source = checked_source(markdown)
      media_map = resolved_media(source, media_resolver, projected: projected)
      call_renderer(
        projected ? "ElefRenderer.renderProjectedArtBlockBare" : "ElefRenderer.renderArtBlock",
        source,
        {
          artHorizontal: !!horizontal,
          mediaMap: media_map,
          allowRemoteMedia: allow_remote_media,
          documentNodes: document_nodes,
          staticPythonFenceLines: Array(static_python_fence_lines).map(&:to_i)
        },
        host_mode.to_s
      )
    end

    def editor_map(source, source_name:, mode:)
      source = checked_source(source, strict: true)

      normalized_mode = mode.to_sym
      raise ArgumentError, "Unsupported document mode" unless %i[presentation document].include?(normalized_mode)

      call_renderer(
        "ElefRenderer.buildEditorMap",
        source,
        { sourceName: source_name.to_s, mode: normalized_mode.to_s }
      ).deep_symbolize_keys
    end

    def work_structure(source, source_name:, mode:)
      source = checked_source(source, strict: true)

      normalized_mode = mode.to_sym
      raise ArgumentError, "Unsupported document mode" unless %i[presentation document].include?(normalized_mode)

      call_renderer(
        "ElefRenderer.buildEditorStructure",
        source,
        { sourceName: source_name.to_s, mode: normalized_mode.to_s }
      ).deep_symbolize_keys
    end

    def search_headings(source, mode:)
      source = checked_source(source, strict: true)
      normalized_mode = mode.to_sym
      raise ArgumentError, "Unsupported document mode" unless %i[presentation document].include?(normalized_mode)

      call_renderer("ElefRenderer.extractMarkdownSearchHeadings", source, normalized_mode.to_s).to_s
    end

    def work_metadata(source, source_name:, mode:, default_theme: "match", default_typography: "book", media_base_url: nil)
      source = checked_source(source, strict: true)

      normalized_mode = mode.to_sym
      raise ArgumentError, "Unsupported document mode" unless %i[presentation document].include?(normalized_mode)

      call_renderer(
        "ElefRenderer.buildWorkMetadata",
        source,
        {
          sourceName: source_name.to_s,
          mode: normalized_mode.to_s,
          defaultTheme: default_theme.to_s,
          defaultTypography: default_typography.to_s,
          mediaBaseUrl: media_base_url.to_s
        }
      ).deep_symbolize_keys
    end

    def slide_position_layout(blocks)
      call_renderer("ElefRenderer.slidePositionLayout", Array(blocks)).deep_symbolize_keys
    end

    def read_style(source)
      call_renderer("ElefRenderer.readStyle", checked_source(source)).deep_symbolize_keys
    end

    def style_overrides(source)
      call_renderer("ElefRenderer.readStyleOverrides", checked_source(source)).deep_symbolize_keys
    end

    def normalize_theme_value(value)
      call_renderer("ElefRenderer.normalizeThemeValue", value.to_s)
    end

    def normalize_typography_value(value)
      call_renderer("ElefRenderer.normalizeTypographyValue", value.to_s)
    end

    def presentation_theme(theme, typography)
      call_renderer("ElefRenderer.presentationTheme", theme.to_s, typography.to_s)
    end

    def with_front_matter_value(source, key, value)
      call_renderer("ElefRenderer.withFrontMatterValue", checked_source(source), key.to_s, value)
    end

    def portable_document_link_metadata(source)
      call_renderer("ElefRenderer.parsePortableDocumentLinks", checked_source(source)).deep_symbolize_keys
    end

    def first_heading(source)
      call_renderer("ElefRenderer.extractFirstMarkdownHeading", checked_source(source))
    end

    def front_matter_has_key?(source, key)
      call_renderer("ElefRenderer.frontMatterHasKey", checked_source(source), key.to_s)
    end

    def replace_first_heading(source, title)
      call_renderer("ElefRenderer.replaceFirstHeading", checked_source(source), title.to_s)
    end

    def source_anchor_lines(source)
      call_renderer("ElefRenderer.sourceAnchorLines", checked_source(source))
    end

    def editor_preview(
      source,
      kind:,
      title:,
      work_id: "",
      media_resolver: nil,
      document_nodes: [],
      style: {},
      margin_settings: {},
      allow_remote_media: true
    )
      source = checked_source(source, strict: true)
      raise ArgumentError, "Unsupported document mode" unless %w[presentation document].include?(kind.to_s)
      raise ArgumentError, "Document links must be a list." unless document_nodes.is_a?(Array)

      media_map = resolved_media(source, media_resolver)
      call_renderer(
        "ElefRenderer.renderPreview",
        {
          source: source,
          kind: kind.to_s,
          title: title.to_s,
          workId: work_id.to_s,
          documentNodes: document_nodes,
          mediaMap: media_map,
          allowRemoteMedia: allow_remote_media == true,
          style: style,
          marginSettings: margin_settings
        }
      ).deep_symbolize_keys
    end

    def resolved_media(source, media_resolver, projected: false)
      return {} unless media_resolver && source.include?("!")

      call_renderer(projected ? "ElefRenderer.collectProjectedMediaReferences" : "ElefRenderer.collectMediaReferences", source)
        .first(MAX_MEDIA_REFERENCES)
        .each_with_object({}) do |reference, entries|
          identifier = reference.match?(/\Aelef-asset:[0-9a-f]{64}\z/i) ? reference.delete_prefix("elef-asset:") : reference
          media = media_resolver.call(identifier)
          next unless media.is_a?(Array) && media.length >= 2 && media[0].present?

          entries[reference] = { src: media[0].to_s, contentType: media[1].to_s }
        rescue StandardError
          raise if reference.match?(/\Aelef-asset:[0-9a-f]{64}\z/i)

          next
        end
    end

    def context
      owner = Thread.current.thread_variable_get(CONTEXT_PID_KEY)
      if owner && owner != Process.pid
        raise "Inherited renderer context; dispose contexts before forking"
      end

      Thread.current.thread_variable_get(CONTEXT_KEY) || begin
        raise LoadError, "shared Elef composed renderer bundle is missing; run npm run build:packages" unless BUNDLE_PATH.file?

        renderer = MiniRacer::Context.new(
          timeout: CONTEXT_TIMEOUT_MS,
          max_memory: CONTEXT_MAX_MEMORY,
          ensure_gc_after_idle: 60_000
        )
        begin
          renderer.eval(BUNDLE_PATH.read, filename: "composed_renderer.js")
        rescue MiniRacer::Error
          safely_dispose(renderer)
          raise
        end
        Thread.current.thread_variable_set(CONTEXT_KEY, renderer)
        Thread.current.thread_variable_set(CONTEXT_PID_KEY, Process.pid)
        renderer
      end
    end

    def call_renderer(function, *arguments)
      renderer = context
      renderer.call(function, *arguments)
    rescue MiniRacer::Error
      reset_context(renderer)
      raise
    end

    def checked_source(source, strict: false)
      raise ArgumentError, "The selected file did not contain readable text." if strict && !source.is_a?(String)

      value = strict ? source : source.to_s
      raise ArgumentError, "Markdown source exceeds the renderer limit" if value.bytesize > MAX_RENDER_BYTES

      value
    end

    def reset_context(renderer = nil)
      current = Thread.current.thread_variable_get(CONTEXT_KEY)
      target = renderer || current
      return unless target

      safely_dispose(target)
      if current.equal?(target)
        Thread.current.thread_variable_set(CONTEXT_KEY, nil)
        Thread.current.thread_variable_set(CONTEXT_PID_KEY, nil)
      end
    end

    def safely_dispose(renderer)
      renderer.dispose
    rescue MiniRacer::Error, StandardError
      nil
    end

    # Puma calls this in its quiescent master before starting worker processes.
    # Never call while another thread is evaluating JavaScript. MiniRacer's
    # single-threaded V8 platform requires both evaluation and disposal to be
    # finished before fork; a PID check alone cannot make an inherited V8 safe.
    def dispose_contexts_before_fork
      Thread.list.each do |thread|
        renderer = thread.thread_variable_get(CONTEXT_KEY)
        next unless renderer

        safely_dispose(renderer)
      ensure
        thread.thread_variable_set(CONTEXT_KEY, nil)
        thread.thread_variable_set(CONTEXT_PID_KEY, nil)
      end
    end
  end
end
