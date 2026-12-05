require "test_helper"

class SourceBlockRendererTest < ActiveSupport::TestCase
  test "annotates rendered document blocks with source line anchors" do
    source = "---\ntheme: dark\n---\n# Title\n\nParagraph content.\n\n- List item"
    html = Source::BlockRenderer.render(source, documents: [], workspace: Workspace.default)

    fragment = Nokogiri::HTML.fragment(html)
    anchors = fragment.css(".document-source-anchor")
    assert_operator anchors.length, :>=, 3
    assert anchors.all? { |anchor| anchor["data-source-anchor"].start_with?("line-") }
    assert anchors.all? { |anchor| anchor["data-source-line"].to_i >= 4 }
  end

  test "calculates position classes for positioned blocks" do
    position = Struct.new(:horizontal, :vertical, :vertical_explicit)
    assert_equal "position-center position-top", Source::BlockRenderer.position_classes(position.new("center", "top", false))
    assert_equal "position-center position-middle position-vertical", Source::BlockRenderer.position_classes(position.new("center", "middle", true))
    assert_equal "position-left position-top", Source::BlockRenderer.position_classes(nil)
  end

  test "renders positioned documents as read-only content with source anchors" do
    source = "# Alignment\n\nLeft block\n\n:::align{center}\n\nCentered block"
    html = Source::BlockRenderer.render(source, documents: [], workspace: Workspace.default)
    fragment = Nokogiri::HTML.fragment(html)
    centered = fragment.css(".document-block").find { |block| block.text.include?("Centered block") }

    assert centered
    assert_includes centered["class"], "position-center"
    assert_match(/line-\d+/, centered["data-source-anchor"])
    assert_empty fragment.css("[contenteditable], [data-editor-block-id], .document-editor-block")
  end

  test "comment-spliced Python fences stay static through the Rails document model" do
    source = "<!-- draft note -->```python run\nprint(1)\n```\n\n```python run\nprint(2)\n```"
    parsed = Source::Document.parse(source, source_name: "Commented Python", mode: :document)
    first, second = parsed.slides.first.blocks

    assert_equal [0], first.static_python_fence_lines
    assert_empty second.static_python_fence_lines

    html = Source::BlockRenderer.render(source, parsed: parsed, documents: [], workspace: Object.new)

    assert_equal 1, Nokogiri::HTML.fragment(html).css(".elef-python-block").length
  end

  test "reader renders projected Markdown without projecting comment splices twice" do
    source = "<!<!-- draft -->--visible-->"
    parsed = Source::Document.parse(source, source_name: "Comment splice", mode: :document)

    assert_equal "<!--visible-->", parsed.slides.first.blocks.first.markdown

    html = Source::BlockRenderer.render(source, parsed: parsed, documents: [], workspace: Object.new)

    assert_includes html, "&lt;!--visible--&gt;"
    refute_includes html, "draft"
  end

  test "maps projected positioned blocks to their original source ranges" do
    source = "First 😀 paragraph\ncontinued\n\n:::align{center}\n\nSecond<!-- draft --> paragraph"
    html = Source::BlockRenderer.render(source, documents: [], workspace: Object.new)
    second_block = Nokogiri::HTML.fragment(html).css(".document-block").last

    assert_equal "6", second_block["data-source-line"]
    assert_equal "line-6", second_block["data-source-anchor"]
  end

  test "server-rendered Markdown never contains the retired visual-editor chrome" do
    source = File.read(Rails.root.join("test/fixtures/files/visual_fidelity.md"))
    html = Source::BlockRenderer.render(source, documents: [], workspace: Workspace.default)
    fragment = Nokogiri::HTML.fragment(html)

    assert_operator fragment.css("h1, h2, p, ul, ol, blockquote, pre").length, :>=, 8
    # Shared KaTeX and image nodes can carry contenteditable="false" so they
    # stay read-only inside the live editor. Reject editable nodes and the
    # retired projection chrome while preserving those semantic markers.
    assert_empty fragment.css(
      '[contenteditable]:not([contenteditable="false"]), [data-editor-block-id], [data-editor-region-id], ' \
      '[data-editor-source-editable], [data-editor-empty-block], [data-presentation-editor-align], [data-action], .document-editor-block'
    )
  end
end
