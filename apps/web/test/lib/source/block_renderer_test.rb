require "test_helper"

class SourceBlockRendererTest < ActiveSupport::TestCase
  test "keeps document blocks without valid source regions non-editable" do
    source = "# Heading\n\nBody"
    editor_map = Source::Document.editor_map(source, mode: :document)
    editor_map[:slides].first[:editable_regions].reject! do |region|
      region[:block_id] == editor_map[:slides].first[:blocks].second[:id]
    end

    html = Source::BlockRenderer.render(
      source,
      editable: true,
      editor_map: editor_map,
      documents: [],
      workspace: Workspace.default
    )
    blocks = Nokogiri::HTML.fragment(html).css(".document-editor-block")
    unmapped = blocks.find { |block| block.text.strip == "Body" }

    assert_equal 2, blocks.length
    assert_equal "true", blocks.first["contenteditable"]
    assert unmapped
    assert_equal "false", unmapped["contenteditable"]
    assert_equal "true", unmapped["aria-readonly"]
    assert_nil unmapped["data-editor-block-id"]
    assert_nil unmapped["data-action"]
  end

  test "comment-spliced Python fences stay static through the Rails document model" do
    source = "<!-- draft note -->```python run\nprint(1)\n```\n\n```python run\nprint(2)\n```"
    parsed = Source::Document.parse(source, source_name: "Commented Python", mode: :document)
    first, second = parsed.slides.first.blocks

    assert_equal [0], first.static_python_fence_lines
    assert_empty second.static_python_fence_lines

    html = Source::BlockRenderer.render(
      source,
      parsed: parsed,
      documents: [],
      workspace: Object.new
    )

    assert_equal 1, Nokogiri::HTML.fragment(html).css(".elef-python-block").length
  end

  test "reader renders projected Markdown without projecting comment splices twice" do
    source = "<!<!-- draft -->--visible-->"
    parsed = Source::Document.parse(source, source_name: "Comment splice", mode: :document)

    assert_equal "<!--visible-->", parsed.slides.first.blocks.first.markdown

    html = Source::BlockRenderer.render(
      source,
      parsed: parsed,
      documents: [],
      workspace: Object.new
    )

    assert_includes html, "&lt;!--visible--&gt;"
    refute_includes html, "draft"
  end

  test "commented visible blocks remain editable in the visual document reader" do
    source = "# Heading\n\nVisible<!-- draft note --> text"
    parsed = Source::Document.parse(source, source_name: "Commented block", mode: :document)
    editor_map = Source::Document.editor_map(source, mode: :document)

    html = Source::BlockRenderer.render(
      source,
      parsed: parsed,
      editable: true,
      editor_map: editor_map,
      documents: [],
      workspace: Workspace.default
    )
    blocks = Nokogiri::HTML.fragment(html).css(".document-editor-block")
    visible_block = blocks.find { |block| block.text.include?("Visible text") }

    assert visible_block
    assert_equal "true", visible_block["contenteditable"]
    refute_includes html, "draft note"
  end

  test "keeps an empty first heading editable and maps a trailing blank paragraph" do
    empty_title_source = "# "
    empty_title_map = Source::Document.editor_map(empty_title_source, mode: :document)
    empty_title_region = empty_title_map[:editable_regions].first
    empty_title_html = Source::BlockRenderer.render(
      empty_title_source,
      editable: true,
      editor_map: empty_title_map,
      documents: [],
      workspace: Workspace.default
    )

    assert_equal "title", empty_title_region[:role]
    assert_equal empty_title_region[:content_range][:start], empty_title_region[:content_range][:end]
    assert_includes empty_title_html, "<h1><br></h1>"

    trailing_blank_map = Source::Document.editor_map("# Heading\n\n", mode: :document)
    trailing_blank_html = Source::BlockRenderer.render(
      "# Heading\n\n",
      editable: true,
      editor_map: trailing_blank_map,
      documents: [],
      workspace: Workspace.default
    )

    assert trailing_blank_map[:slides].first[:blocks].last[:empty_placeholder]
    assert_includes trailing_blank_html, 'data-editor-empty-block="true"'

    internal_blank_source = "# Heading\n\n\n\nBody"
    internal_blank_map = Source::Document.editor_map(internal_blank_source, mode: :document)
    internal_blank_html = Source::BlockRenderer.render(
      internal_blank_source,
      editable: true,
      editor_map: internal_blank_map,
      documents: [],
      workspace: Workspace.default
    )
    internal_blocks = Nokogiri::HTML.fragment(internal_blank_html).css(".document-editor-block")

    block_ids = internal_blocks.map { |block| block["data-editor-block-id"] }
    assert_equal ["slide-1-block-1", "slide-1-empty-1", "slide-1-block-2"], block_ids
  end

  test "renders empty trailing list and quote lines as editable caret targets" do
    list_source = "# Heading\n\n- First item\n- "
    list_map = Source::Document.editor_map(list_source, mode: :document)
    list_html = Source::BlockRenderer.render(
      list_source,
      editable: true,
      editor_map: list_map,
      documents: [],
      workspace: Workspace.default
    )
    list_items = Nokogiri::HTML.fragment(list_html).css(".document-editor-block ul > li")

    assert_equal 2, list_items.length, list_html
    assert_equal ["br"], list_items.last.element_children.map(&:name)

    quote_source = "# Heading\n\n> First line\n> "
    quote_map = Source::Document.editor_map(quote_source, mode: :document)
    quote_html = Source::BlockRenderer.render(
      quote_source,
      editable: true,
      editor_map: quote_map,
      documents: [],
      workspace: Workspace.default
    )
    quote_lines = Nokogiri::HTML.fragment(quote_html).css(".document-editor-block blockquote > p")

    assert_equal 2, quote_lines.length, quote_html
    assert_equal ["br"], quote_lines.last.element_children.map(&:name)
  end

  test "keeps a trailing list or quote marker editable when its source has no following space" do
    [
      ["# Heading\n\n- First item\n-", ".document-editor-block ul > li"],
      ["# Heading\n\n> First line\n>", ".document-editor-block blockquote > p"]
    ].each do |source, selector|
      editor_map = Source::Document.editor_map(source, mode: :document)
      html = Source::BlockRenderer.render(
        source,
        editable: true,
        editor_map: editor_map,
        documents: [],
        workspace: Workspace.default
      )
      last_line = Nokogiri::HTML.fragment(html).css(selector).last

      assert_equal ["br"], last_line.element_children.map(&:name), html
    end
  end

  test "annotates non-editable document blocks with source line anchors" do
    source = "---\ntheme: dark\n---\n# Title\n\nParagraph content.\n\n- List item"
    html = Source::BlockRenderer.render(
      source,
      editable: false,
      documents: [],
      workspace: Workspace.default
    )

    fragment = Nokogiri::HTML.fragment(html)
    anchors = fragment.css(".document-source-anchor")
    assert_operator anchors.length, :>=, 3
    assert anchors.all? { |a| a["data-source-anchor"].start_with?("line-") }
    assert anchors.all? { |a| a["data-source-line"].to_i >= 4 } # front matter is lines 1-3
  end

  test "calculates position classes for positioned blocks" do
    Position = Struct.new(:horizontal, :vertical, :vertical_explicit)

    pos_default = Position.new("center", "top", false)
    assert_equal "position-center position-top", Source::BlockRenderer.position_classes(pos_default)

    pos_staged = Position.new("center", "middle", true)
    assert_equal "position-center position-middle position-vertical", Source::BlockRenderer.position_classes(pos_staged)

    assert_equal "position-left position-top", Source::BlockRenderer.position_classes(nil)
  end

  test "maps projected positioned blocks to their original source ranges" do
    source = "First 😀 paragraph\ncontinued\n\n:::align{center}\n\nSecond<!-- draft --> paragraph"
    html = Source::BlockRenderer.render(source, documents: [], workspace: Object.new)
    second_block = Nokogiri::HTML.fragment(html).css(".document-block").last

    assert_equal "6", second_block["data-source-line"]
    assert_equal "line-6", second_block["data-source-anchor"]
  end

  test "maps document position metadata to its content block in the editable preview" do
    source = "# Alignment\n\nLeft block\n\n:::align{center}\n\nCentered block\n\n:::align{right}\n\nRight block"
    editor_map = Source::Document.editor_map(source, mode: :document)
    slide = editor_map[:slides].first
    blocks = slide[:blocks].reject { |block| block[:empty_placeholder] }
    centered = blocks.find { |block| block[:markdown] == "Centered block" }
    centered_directive = slide[:directives].find { |directive| directive[:id] == centered[:position_directive_id] }

    assert_equal [nil, "center", "right"], blocks.drop(1).map { |block| block.dig(:position, :horizontal) }
    assert_equal source.index("Centered block"), centered[:range][:start]
    assert_equal source.index(":::align{center}"), centered_directive[:range][:start]

    html = Source::BlockRenderer.render(
      source,
      editable: true,
      editor_map: editor_map,
      documents: [],
      workspace: Workspace.default
    )
    fragment = Nokogiri::HTML.fragment(html)
    centered_element = fragment.css(".document-editor-block").find { |block| block.text.include?("Centered block") }
    centered_control = fragment.css("[data-visual-editor-block-id]").find { |control| control["data-visual-editor-block-id"] == centered[:id] }
    left_block = blocks.find { |block| block[:markdown] == "Left block" }
    left_control = fragment.css("[data-visual-editor-block-id]").find { |control| control["data-visual-editor-block-id"] == left_block[:id] }

    assert_includes centered_element["class"], "position-center"
    assert_equal "center", centered_control.at_css("option[selected]")["value"]
    assert_equal "left", left_control.at_css("option[selected]")["value"]
    refute_includes html, "Automatic position"
    refute_includes html, ":::align"
  end

  test "validates editable mapping boundary conditions" do
    renderer = Source::BlockRenderer
    region = { id: 1, block_id: "b1", editable: true, content_range: { start: 0, end: 10 } }
    mapped = { id: "b1", markdown: "hello", editable_region_id: 1 }

    assert renderer.valid_editable_mapping?(mapped, region, "hello", "hello", 15)

    # Markdown mismatch
    refute renderer.valid_editable_mapping?(mapped, region, "different", "hello", 15)
    refute renderer.valid_editable_mapping?(mapped, region, "hello", "different", 15)

    # Region not editable
    refute renderer.valid_editable_mapping?(mapped, region.merge(editable: false), "hello", "hello", 15)

    # Mismatched ids
    refute renderer.valid_editable_mapping?(mapped.merge(editable_region_id: 2), region, "hello", "hello", 15)
    refute renderer.valid_editable_mapping?(mapped, region.merge(block_id: "b2"), "hello", "hello", 15)

    # Out of bounds range
    refute renderer.valid_editable_mapping?(mapped, region.merge(content_range: { start: 5, end: 20 }), "hello", "hello", 15)

    # Inverted range
    refute renderer.valid_editable_mapping?(mapped, region.merge(content_range: { start: 10, end: 5 }), "hello", "hello", 15)

    # Negative start
    refute renderer.valid_editable_mapping?(mapped, region.merge(content_range: { start: -1, end: 5 }), "hello", "hello", 15)
  end

  test "wraps editable media in figure and caption" do
    rendered = '<img src="/pic.png" alt="Alt text">'
    markdown = '![Alt text](/pic.png)'
    html = Source::BlockRenderer.editable_media(rendered, markdown)

    assert_includes html, '<figure class="editor-media">'
    assert_includes html, '<figcaption class="editor-media-caption" aria-label="Editable image alt text" title="Edit image alt text">Alt text</figcaption>'
  end

  test "keeps Mermaid fences read-only and other fenced code editable" do
    source = "```mermaid\nflowchart LR\n  A[Research] --> B[Design]\n```\n\n```ruby\nputs 'hi'\n```"

    %i[document presentation].each do |mode|
      editor_map = Source::Document.editor_map(source, mode: mode)
      html = Source::BlockRenderer.render(
        source,
        editable: true,
        editor_map: editor_map,
        documents: [],
        workspace: Workspace.default
      )
      blocks = Nokogiri::HTML.fragment(html).css(".document-editor-block, .slide")
      mermaid_block = blocks.find { |block| block.at_css("pre.mermaid") }
      ruby_block = blocks.find { |block| block.at_css("code.highlight") }

      assert mermaid_block, "expected a Mermaid block in #{mode} mode"
      assert_equal "false", mermaid_block["contenteditable"]
      assert_equal "true", mermaid_block["aria-readonly"]
      assert ruby_block, "expected a Ruby code block in #{mode} mode"
      assert_equal "true", ruby_block["contenteditable"]
    end
  end

  test "editable projection preserves reader-identical block content and position" do
    source = File.read(Rails.root.join("test/fixtures/files/visual_fidelity.md"))
    editor_map = Source::Document.editor_map(source, mode: :document)
    reader_html = Source::BlockRenderer.render(source, documents: [], workspace: Workspace.default)
    editor_html = Source::BlockRenderer.render(
      source,
      editable: true,
      editor_map: editor_map,
      documents: [],
      workspace: Workspace.default
    )

    reader_blocks = reader_block_contents(reader_html)
    editor_blocks = editor_block_contents(editor_html)

    assert_operator reader_blocks.length, :>=, 8, "fidelity fixture must stay rich"
    assert_equal reader_blocks.length, editor_blocks.length, "reader and editor must expose the same blocks"
    assert_not_includes editor_html, "data-editor-empty-block"
    reader_blocks.zip(editor_blocks).each_with_index do |(reader, editor), index|
      assert_equal reader[:html], editor[:html], "block #{index} content differs between reader and editor"
      assert_equal reader[:position], editor[:position], "block #{index} position classes differ between reader and editor"
    end
  end

  private

  # Reader block content: the flat path emits bare blocks with anchor spans,
  # the positioned path wraps blocks in .document-block divs. Both normalize
  # to bare content plus position classes.
  def reader_block_contents(html)
    fragment = Nokogiri::HTML.fragment(html)
    fragment.css(".document-source-anchor").remove
    fragment.children.select(&:element?).map do |element|
      if element.matches?(".document-block")
        { html: element.inner_html, position: element["class"].to_s.split - %w[document-block] }
      else
        { html: element.to_html, position: [] }
      end
    end
  end

  # Editor block content: unwrap shells and editing-only media figures so the
  # shared inner render can be compared with the reader byte for byte.
  def editor_block_contents(html)
    fragment = Nokogiri::HTML.fragment(html)
    fragment.css(".document-editor-block").map do |block|
      inner = Nokogiri::HTML.fragment(block.inner_html)
      inner.css("figure.editor-media").each do |figure|
        figure.css("figcaption.editor-media-caption").remove
        figure.replace(figure.inner_html)
      end
      { html: inner.to_html, position: block["class"].to_s.split - %w[document-editor-block] }
    end
  end
end
