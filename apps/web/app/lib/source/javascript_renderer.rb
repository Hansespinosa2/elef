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
      context.call("ElefRenderer.buildDocumentGraph", documents).deep_symbolize_keys
    end

    def rewrite_document_link_title(source, old_title, new_title)
      context.call("ElefRenderer.rewriteDocumentLinkTitle", source.to_s, old_title.to_s, new_title.to_s)
    end

    def omit_markdown_comments_many(sources)
      markdown_sources = Array(sources).map(&:to_s)
      indexes = markdown_sources.each_index.select { |index| markdown_sources[index].include?("<!--") }
      return markdown_sources if indexes.empty?

      if indexes.any? { |index| markdown_sources[index].bytesize > MAX_RENDER_BYTES }
        raise ArgumentError, "Markdown source exceeds the renderer limit"
      end

      renderer = context
      each_comment_projection_batch(indexes, markdown_sources) do |batch|
        projected = renderer.call(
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
      context.call("ElefRenderer.extractDocumentLinkTokens", source.to_s)
        .map(&:deep_symbolize_keys)
    end

    def resolve_art_bindings(source)
      context.call("ElefRenderer.resolveArtBindings", source.to_s).deep_symbolize_keys
    end

    def linkable_document_titles(titles)
      context.call("ElefRenderer.linkableDocumentTitles", Array(titles).map(&:to_s))
    end

    def render(markdown, media_resolver: nil, document_nodes: [], allow_remote_media: true, bare: false, static_python_fence_lines: [], projected: false)
      source = markdown.to_s
      raise ArgumentError, "Markdown source exceeds the renderer limit" if source.bytesize > MAX_RENDER_BYTES

      renderer = context
      media_map = resolved_media(renderer, source, media_resolver, projected: projected)
      renderer.call(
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

    def render_art_block(markdown, host_mode: "flowing", media_resolver: nil, document_nodes: [], allow_remote_media: true, static_python_fence_lines: [], projected: false)
      source = markdown.to_s
      raise ArgumentError, "Markdown source exceeds the renderer limit" if source.bytesize > MAX_RENDER_BYTES

      renderer = context
      media_map = resolved_media(renderer, source, media_resolver, projected: projected)
      renderer.call(
        projected ? "ElefRenderer.renderProjectedArtBlockBare" : "ElefRenderer.renderArtBlock",
        source,
        {
          mediaMap: media_map,
          allowRemoteMedia: allow_remote_media,
          documentNodes: document_nodes,
          staticPythonFenceLines: Array(static_python_fence_lines).map(&:to_i)
        },
        host_mode.to_s
      )
    end

    def editor_map(source, source_name:, mode:)
      raise ArgumentError, "The selected file did not contain readable text." unless source.is_a?(String)
      raise ArgumentError, "Markdown source exceeds the renderer limit" if source.bytesize > MAX_RENDER_BYTES

      normalized_mode = mode.to_sym
      raise ArgumentError, "Unsupported document mode" unless %i[presentation document].include?(normalized_mode)

      context.call(
        "ElefRenderer.buildEditorMap",
        source,
        { sourceName: source_name.to_s, mode: normalized_mode.to_s }
      ).deep_symbolize_keys
    end

    def work_structure(source, source_name:, mode:)
      raise ArgumentError, "The selected file did not contain readable text." unless source.is_a?(String)

      normalized_mode = mode.to_sym
      raise ArgumentError, "Unsupported document mode" unless %i[presentation document].include?(normalized_mode)

      context.call(
        "ElefRenderer.buildEditorStructure",
        source,
        { sourceName: source_name.to_s, mode: normalized_mode.to_s }
      ).deep_symbolize_keys
    end

    def slide_position_layout(blocks)
      context.call("ElefRenderer.slidePositionLayout", Array(blocks)).deep_symbolize_keys
    end

    def read_style(source)
      context.call("ElefRenderer.readStyle", source.to_s).deep_symbolize_keys
    end

    def style_overrides(source)
      context.call("ElefRenderer.readStyleOverrides", source.to_s).deep_symbolize_keys
    end

    def normalize_theme_value(value)
      context.call("ElefRenderer.normalizeThemeValue", value.to_s)
    end

    def normalize_typography_value(value)
      context.call("ElefRenderer.normalizeTypographyValue", value.to_s)
    end

    def with_front_matter_value(source, key, value)
      context.call("ElefRenderer.withFrontMatterValue", source.to_s, key.to_s, value)
    end

    def portable_document_link_metadata(source)
      context.call("ElefRenderer.parsePortableDocumentLinks", source.to_s).deep_symbolize_keys
    end

    def first_heading(source)
      context.call("ElefRenderer.extractFirstMarkdownHeading", source.to_s)
    end

    def front_matter_has_key?(source, key)
      context.call("ElefRenderer.frontMatterHasKey", source.to_s, key.to_s)
    end

    def replace_first_heading(source, title)
      context.call("ElefRenderer.replaceFirstHeading", source.to_s, title.to_s)
    end

    def source_anchor_lines(source)
      context.call("ElefRenderer.sourceAnchorLines", source.to_s)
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
      raise ArgumentError, "The selected file did not contain readable text." unless source.is_a?(String)
      raise ArgumentError, "Markdown source exceeds the renderer limit" if source.bytesize > MAX_RENDER_BYTES
      raise ArgumentError, "Unsupported document mode" unless %w[presentation document].include?(kind.to_s)
      raise ArgumentError, "Document links must be a list." unless document_nodes.is_a?(Array)

      renderer = context
      media_map = resolved_media(renderer, source, media_resolver)
      renderer.call(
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

    def resolved_media(renderer, source, media_resolver, projected: false)
      return {} unless media_resolver && source.include?("!")

      renderer.call(projected ? "ElefRenderer.collectProjectedMediaReferences" : "ElefRenderer.collectMediaReferences", source)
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
        ).tap do |renderer|
          renderer.eval(BUNDLE_PATH.read, filename: "composed_renderer.js")
        end
        Thread.current.thread_variable_set(CONTEXT_KEY, renderer)
        Thread.current.thread_variable_set(CONTEXT_PID_KEY, Process.pid)
        renderer
      end
    end

    # Puma calls this in its quiescent master before starting worker processes.
    # Never call while another thread is evaluating JavaScript. MiniRacer's
    # single-threaded V8 platform requires both evaluation and disposal to be
    # finished before fork; a PID check alone cannot make an inherited V8 safe.
    def dispose_contexts_before_fork
      Thread.list.each do |thread|
        renderer = thread.thread_variable_get(CONTEXT_KEY)
        next unless renderer

        renderer.dispose
        thread.thread_variable_set(CONTEXT_KEY, nil)
        thread.thread_variable_set(CONTEXT_PID_KEY, nil)
      end
    end
  end
end
