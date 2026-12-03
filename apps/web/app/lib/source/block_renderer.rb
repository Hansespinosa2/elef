module Source
  module BlockRenderer
    module_function

    def render(source, source_name: "Untitled document", parsed: nil, documents: nil, workspace: nil, media_resolver: nil, editable: false, editor_map: nil)
      parsed ||= Source::Document.parse(source.to_s, source_name: source_name, mode: :document)
      workspace ||= documents&.first&.workspace || Workspace.default
      documents ||= ::Document.where(workspace: workspace).to_a
      slide = parsed.slides.first
      return "".html_safe unless slide

      if editable
        editor_map ||= Source::Document.editor_map(source.to_s.gsub(/\r\n?/, "\n"), source_name: source_name, mode: :document)
        mapped_blocks = editor_map.dig(:slides, 0, :blocks) || []
        mapped_content_blocks = mapped_blocks.reject { |mapped| mapped[:empty_placeholder] }
        projected_mapped_markdown = Source::JavascriptRenderer.omit_markdown_comments_many(
          mapped_content_blocks.map { |mapped| mapped[:markdown].to_s }
        )
        empty_blocks = mapped_blocks.select { |mapped| mapped[:empty_placeholder] }
        mapped_regions = editor_map.dig(:slides, 0, :editable_regions) || []
        regions_by_block_id = mapped_regions.index_by { |region| region[:block_id] }
        html = +""
        empty_block_index = 0
        append_empty_block = lambda do |mapped|
          region = regions_by_block_id[mapped[:id]]
          next unless region&.dig(:editable)

          html << %(<div class="document-editor-block" data-editor-region-id="#{ERB::Util.html_escape(region[:id])}" data-editor-block-id="#{ERB::Util.html_escape(mapped[:id])}" data-editor-empty-block="true" contenteditable="true" role="textbox" aria-label="Editable Markdown block" aria-multiline="true" spellcheck="true" data-action="input->visual-editor#projectionInput focus->visual-editor#blockFocus blur->visual-editor#blockBlur"><p><br></p></div>)
        end
        slide.blocks.each_with_index do |block, index|
          mapped = mapped_content_blocks[index]
          while (placeholder = empty_blocks[empty_block_index]) && placeholder[:range][:start] <= (mapped&.dig(:range, :start) || Float::INFINITY)
            append_empty_block.call(placeholder)
            empty_block_index += 1
          end
          region = regions_by_block_id[mapped&.dig(:id)]
          valid_mapping = valid_editable_mapping?(
            mapped,
            region,
            projected_mapped_markdown[index].to_s,
            block.markdown,
            editor_map[:source_length]
          )
          classes = position_classes(block.position)
          class_names = ["document-editor-block", classes].reject(&:blank?).join(" ")
          if valid_mapping
            attributes = %( class="#{ERB::Util.html_escape(class_names)}" data-editor-region-id="#{ERB::Util.html_escape(mapped[:editable_region_id].to_s)}" data-editor-block-id="#{ERB::Util.html_escape(mapped[:id].to_s)}" contenteditable="true" role="textbox" aria-label="Editable Markdown block" aria-multiline="true" spellcheck="true" data-action="input->visual-editor#projectionInput focus->visual-editor#blockFocus blur->visual-editor#blockBlur")
          else
            attributes = %( class="#{ERB::Util.html_escape(class_names)}" contenteditable="false" aria-readonly="true")
          end
          render_source, caret_token = if valid_mapping && %w[list quote].include?(mapped[:kind])
            editable_structured_render_source(block.markdown, mapped[:kind])
          else
            [block.markdown, nil]
          end
          rendered = if region&.dig(:empty_heading)
            "<h1><br></h1>"
          elsif block.art
            render_art(block.markdown, documents: documents, media_resolver: media_resolver, host_mode: "flowing", static_python_fence_lines: block.static_python_fence_lines)
          else
            DocumentLinks::Renderer.render(
              render_source,
              documents: documents,
              workspace: workspace,
              media_resolver: media_resolver,
              static_python_fence_lines: block.static_python_fence_lines,
              projected: true
            )
          end
          rendered = editable_media(rendered, block.markdown) if valid_mapping && mapped[:kind] == "image"
          if valid_mapping && !mapped[:art] && %w[list quote].include?(mapped[:kind])
            rendered = editable_trailing_structured_line(rendered, mapped[:markdown], mapped[:kind], caret_token)
          end
          html << %(<div class="document-editor-block-shell"><div#{attributes}>#{rendered}</div>#{position_control(mapped)}</div>)
        end
        while (placeholder = empty_blocks[empty_block_index])
          append_empty_block.call(placeholder)
          empty_block_index += 1
        end
        return html.html_safe
      end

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
            render_art(block.markdown, documents: documents, media_resolver: media_resolver, host_mode: "flowing", static_python_fence_lines: block.static_python_fence_lines)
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

    def source_line_for(source, markdown, offset)
      needle = markdown.to_s.lines.first.to_s.strip
      line = source.to_s.lines.find_index { |candidate| candidate.strip == needle }
      line ? line + 1 : source_anchor_lines(source)[offset] || 1
    end

    def source_line_at_offset(source, utf16_offset)
      utf16 = source.encode("UTF-16LE")
      character_offset = Source::Document.char_offset(utf16, utf16_offset)
      source[0...character_offset].scan(/\r\n|\r|\n/).length + 1
    end

    def valid_editable_mapping?(mapped, region, mapped_markdown, rendered_markdown, source_length)
      return false unless mapped && region && region[:editable]
      return false unless mapped_markdown == rendered_markdown && mapped[:editable_region_id] == region[:id]
      return false unless region[:block_id] == mapped[:id]

      range = region[:content_range]
      range.is_a?(Hash) && range[:start].is_a?(Integer) && range[:end].is_a?(Integer) &&
        range[:start] >= 0 && range[:start] <= range[:end] && range[:end] <= source_length.to_i
    end

    def position_classes(position)
      return "position-left position-top" unless position

      classes = ["position-#{position.horizontal}", "position-#{position.vertical}"]
      classes << "position-vertical" if position.vertical_explicit
      classes.join(" ")
    end

    def render_art(markdown, documents:, media_resolver:, host_mode:, static_python_fence_lines: [])
      Source::Renderer.render_art_block(
        markdown,
        host_mode: host_mode,
        media_resolver: media_resolver,
        document_nodes: DocumentLinks::Renderer.javascript_document_nodes(Array(documents)),
        static_python_fence_lines: static_python_fence_lines,
        projected: true
      )
    end

    def position_control(mapped)
      return "" unless mapped

      horizontal = mapped.dig(:position, :horizontal) || "left"
      options = %w[left center right].map do |value|
        [value.titleize, value, value == horizontal]
      end
      options = options.map do |label, value, selected|
        selected = selected ? " selected" : ""
        %(<option value="#{value}"#{selected}>#{ERB::Util.html_escape(label)}</option>)
      end.join

      %(<label class="document-block-position-control" data-action="pointerdown->visual-editor#positionControlOpened">Align <select aria-label="Block alignment" data-visual-editor-block-id="#{ERB::Util.html_escape(mapped[:id].to_s)}" data-action="focus->visual-editor#positionControlOpened keydown->visual-editor#positionControlKeydown change->visual-editor#alignmentChanged">#{options}</select></label>)
    end

    def editable_media(rendered, markdown)
      alt = markdown.to_s.match(/\A\s*!\[([^\]]*)\]/)&.[](1).to_s
      %(<figure class="editor-media">#{rendered}<figcaption class="editor-media-caption" aria-label="Editable image alt text" title="Edit image alt text">#{ERB::Util.html_escape(alt)}</figcaption></figure>)
    end

    def editable_structured_render_source(markdown, kind)
      lines = markdown.to_s.split("\n")
      last_line = lines.last.to_s
      marker = if kind == "list"
        last_line.match(/\A([ \t]*(?:[-*+]|\d+[.)])[ \t]*)\z/)&.[](1)
      elsif kind == "quote"
        last_line.match(/\A([ \t]*>[ \t]*)\z/)&.[](1)
      end
      return [markdown, nil] unless marker
      marker = "#{marker} " unless marker.match?(/[ \t]\z/)

      token = "ELEFCARETPLACEHOLDER"
      token += "_" while markdown.include?(token)
      lines.insert(-1, marker.rstrip) if kind == "quote" && lines.length > 1
      lines[-1] = "#{marker}#{token}"
      [lines.join("\n"), token]
    end

    def editable_trailing_structured_line(rendered, markdown, kind, caret_token = nil)
      last_line = markdown.to_s.split("\n").last.to_s
      empty_list_item = kind == "list" && last_line.match?(/\A[ \t]*(?:[-*+]|\d+[.)])[ \t]*\z/)
      empty_quote_line = kind == "quote" && last_line.match?(/\A[ \t]*>[ \t]*\z/)
      return rendered unless caret_token && (empty_list_item || empty_quote_line)

      fragment = Nokogiri::HTML.fragment(rendered)
      if empty_list_item
        last_item = fragment.css("li").reverse.find { |item| item.text.include?(caret_token) }
        return rendered unless last_item

        last_item.children.remove
        last_item.add_child("<br>")
      else
        quote_line = fragment.css("blockquote p, blockquote div").reverse.find { |line| line.text.include?(caret_token) }
        return rendered unless quote_line

        quote_line.children.remove
        quote_line.add_child("<br>")
      end

      fragment.to_html
    end
  end
end
