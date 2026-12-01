module Source
  module BlockRenderer
    module_function

    def render(source, source_name: "Untitled document", parsed: nil, documents: nil, workspace: nil, media_resolver: nil)
      parsed ||= Source::Document.parse(source.to_s, source_name: source_name, mode: :document)
      workspace ||= documents&.first&.workspace || Workspace.default
      documents ||= ::Document.where(workspace: workspace).to_a
      slide = parsed.slides.first
      return "".html_safe unless slide

      if slide.blocks.any? { |block| block.position || block.art }
        lines_by_content = {}
        source.to_s.lines.each_with_index { |line, line_index| lines_by_content[line.strip] ||= line_index + 1 }
        anchor_lines = source_anchor_lines(source)
        rendered = slide.blocks.map.with_index do |block, index|
          classes = position_classes(block.position)
          line = lines_by_content[block.markdown.to_s.lines.first.to_s.strip] || anchor_lines[index] || 1
          content = if block.art
            render_art(block.markdown, documents: documents, media_resolver: media_resolver, host_mode: "flowing")
          else
            DocumentLinks::Renderer.render(block.markdown, documents: documents, workspace: workspace, media_resolver: media_resolver)
          end
          %(<div class="document-block #{classes}" data-source-anchor="line-#{line}" data-source-line="#{line}">#{content}</div>)
        end.join.html_safe
      else
        annotate_source_anchors(
          DocumentLinks::Renderer.render(slide.markdown, documents: documents, workspace: workspace, media_resolver: media_resolver),
          source
        )
      end
    end

    def annotate_source_anchors(html, source)
      lines = source_anchor_lines(source)
      tag_index = 0
      annotated = html.to_s.gsub(/<(h[1-6]|p|ul|ol|pre|blockquote|table|hr)(?=\s|>)/i) do |opening|
        line = lines[[tag_index, lines.length - 1].min] || 1
        tag_index += 1
        %(<span class="document-source-anchor" data-source-anchor="line-#{line}" data-source-line="#{line}" aria-hidden="true"></span>#{opening})
      end
      return annotated.html_safe if tag_index.positive?

      %(<div class="document-anchor-root" data-source-anchor="document-root" data-source-line="1">#{annotated}</div>).html_safe
    end

    def source_anchor_lines(source)
      Source::JavascriptRenderer.source_anchor_lines(source.to_s)
    end

    def position_classes(position)
      return "position-left position-top" unless position

      classes = ["position-#{position.horizontal}", "position-#{position.vertical}"]
      classes << "position-vertical" if position.vertical_explicit
      classes.join(" ")
    end

    def render_art(markdown, documents:, media_resolver:, host_mode:)
      Source::Renderer.render_art_block(
        markdown,
        host_mode: host_mode,
        media_resolver: media_resolver,
        document_nodes: DocumentLinks::Renderer.javascript_document_nodes(Array(documents))
      )
    end
  end
end
