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
        editor_map ||= Source::Document.editor_map(source.to_s, source_name: source_name, mode: :document)
        mapped_blocks = Array(editor_map.dig(:slides, 0, :blocks)).reject { |mapped| mapped[:empty_placeholder] }
        projected_mapped_markdown = Source::JavascriptRenderer.omit_markdown_comments_many(
          mapped_blocks.map { |mapped| mapped[:markdown].to_s }
        )
        anchor_lines = source_anchor_lines(source)
        rendered = slide.blocks.map.with_index do |block, index|
          classes = position_classes(block.position)
          mapped = mapped_blocks[index]
          mapped_line = if mapped && projected_mapped_markdown[index] == block.markdown && mapped.dig(:range, :start).is_a?(Integer)
            source_line_at_offset(source.to_s, mapped[:range][:start])
          end
          line = mapped_line || lines_by_content[block.markdown.to_s.lines.first.to_s.strip] || anchor_lines[index] || 1
          content = if block.art
            render_art(block.markdown, horizontal: block.art[:horizontal], documents: documents, media_resolver: media_resolver, host_mode: "flowing", static_python_fence_lines: block.static_python_fence_lines)
          else
            DocumentLinks::Renderer.render(
              block.markdown,
              documents: documents,
              workspace: workspace,
              media_resolver: media_resolver,
              static_python_fence_lines: block.static_python_fence_lines,
              projected: true
            )
          end
          %(<div class="document-block #{classes}" data-source-anchor="line-#{line}" data-source-line="#{line}">#{content}</div>)
        end.join.html_safe
      else
        annotate_source_anchors(
          DocumentLinks::Renderer.render(
            slide.markdown,
            documents: documents,
            workspace: workspace,
            media_resolver: media_resolver,
            static_python_fence_lines: slide.static_python_fence_lines,
            projected: true
          ),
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

    def source_line_at_offset(source, utf16_offset)
      utf16 = source.encode("UTF-16LE")
      character_offset = Source::Document.char_offset(utf16, utf16_offset)
      source[0...character_offset].scan(/\r\n|\r|\n/).length + 1
    end

    def position_classes(position)
      return "position-left position-top" unless position

      classes = ["position-#{position.horizontal}", "position-#{position.vertical}"]
      classes << "position-vertical" if position.vertical_explicit
      classes.join(" ")
    end

    def render_art(markdown, horizontal:, documents:, media_resolver:, host_mode:, static_python_fence_lines: [])
      Source::Renderer.render_art_block(
        markdown,
        host_mode: host_mode,
        horizontal: horizontal,
        media_resolver: media_resolver,
        document_nodes: DocumentLinks::Renderer.javascript_document_nodes(Array(documents)),
        static_python_fence_lines: static_python_fence_lines,
        projected: true
      )
    end
  end
end
