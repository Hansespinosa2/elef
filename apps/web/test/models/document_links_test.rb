require "test_helper"

class DocumentLinksTest < ActiveSupport::TestCase
  setup do
    Document.delete_all
  end

  test "parses links outside inline and fenced code" do
    source = "See [[Target]] and `[[Inline code]]`.\n\n    [[Indented code]]\n\n```markdown\n[[Fenced code]]\n```\n\n~~~\n[[Tilde fence]]\n~~~"

    assert_equal ["Target"], DocumentLinks::Parser.parse(source).map(&:title)
  end

  test "streaming link parsing matches shared parsing rules and Ruby offsets" do
    source = "😀 [[Visible|label]] `[[Inline]]` \\[[Escaped]]\n\n```markdown\n[[Fenced]]\n````\u00a0\n[[Next]]\n\n~~~markdown\n[[Fenced again]]\n~~~\ufeff\n[[After FEFF]]"

    expected = DocumentLinks::Parser.parse(source)
    streaming = DocumentLinks::Parser.parse_streaming(source)
    assert_equal expected, streaming
    assert_equal ["Visible|label", "Next", "After FEFF"], streaming.map(&:title)
  end

  test "streaming parser handles many links on one long line" do
    source = Array.new(2_000) { |index| "[[Link #{index}]]" }.join(" ")

    assert_equal 2_000, DocumentLinks::Parser.parse_streaming(source).length
  end

  test "streaming parser advances linearly through unmatched openers" do
    source = "[[" * 20_000

    assert_empty DocumentLinks::Parser.parse_streaming(source)
  end

  test "streaming parser keeps byte scans aligned after a Unicode prefix" do
    source = ("😀" * 100) + " `[[Hidden]]` [[Visible]]"

    tokens = DocumentLinks::Parser.parse_streaming(source)

    assert_equal ["Visible"], tokens.map(&:title)
    assert_equal "[[Visible]]", source[tokens.first.start...tokens.first.end]
  end

  test "chunk streaming reassembles UTF-8 characters split across byte chunks" do
    source = "😀 [[Visible]]"
    chunks = source.b.bytes.each_slice(3).map { |bytes| bytes.pack("C*") }

    token = DocumentLinks::Parser.each_streaming_chunks(chunks).to_a.sole

    assert_equal "Visible", token.title
    assert_equal 2, token.start
    assert_equal "[[Visible]]", source[token.start...token.end]
  end

  test "chunk streaming preserves links within a long line and character offsets" do
    source = "😀 " + ("x" * (17 * 1024 * 1024)) + " [[Late]]"
    chunks = Enumerator.new do |output|
      offset = 0
      while offset < source.bytesize
        output << source.byteslice(offset, 512 * 1024)
        offset += 512 * 1024
      end
    end

    tokens = DocumentLinks::Parser.each_streaming_chunks(chunks).to_a

    assert_equal ["Late"], tokens.map(&:title)
    assert_equal source.index("[[Late]]"), tokens.last.start
  end

  test "chunk streaming reports when a single line exceeds its hard bound" do
    source = ("x" * 80) + " [[Skipped]]\n[[Indexed after the line]]"
    chunks = Enumerator.new do |output|
      offset = 0
      while offset < source.bytesize
        output << source.byteslice(offset, 7)
        offset += 7
      end
    end
    tokens = []

    complete = stub_const(DocumentLinks::Parser, :MAX_STREAMING_LINE_BYTES, 32) do
      DocumentLinks::Parser.each_streaming_chunks(chunks) { |token| tokens << token }
    end

    refute complete
    assert_equal ["Indexed after the line"], tokens.map(&:title)
    assert_equal source.index("[[Indexed after the line]]"), tokens.first.start
  end

  test "streaming parser bounds allocations for a dense one-line backtick sequence" do
    source = ("`a" * 200_000) + " [[Target]]"
    GC.start
    allocated_before = GC.stat(:total_allocated_objects)

    tokens = DocumentLinks::Parser.parse_streaming(source)
    allocated = GC.stat(:total_allocated_objects) - allocated_before

    assert_equal ["Target"], tokens.map(&:title)
    assert_operator allocated, :<, 1_000
  end

  test "large repeated link sets keep exact source tokens while indexing one derived edge" do
    target = Document.create!(title: "Target", source: "# Target")
    source = Document.create!(
      title: "Many links",
      source: Array.new(10_005, "[[Target|read this]]").join(" ")
    )

    assert_equal "[]", source[:document_link_tokens]
    assert_equal true, JSON.parse(source[:presentation_card_preview]).fetch("document_link_tokens_omitted")
    assert_equal 10_005, DocumentLink.where(source_work_id: source.id, target_token: target.title).count
    assert_equal 10_005, source.outgoing_link_tokens.length
    assert_equal "Target|read this", source.outgoing_link_tokens.first.title
    parser = DocumentLinks::Parser.singleton_class
    original_each_streaming = DocumentLinks::Parser.method(:each_streaming)
    parser.define_method(:each_streaming) { |*_args, **_kwargs| raise "large link page reparsed Markdown" }
    begin
      assert_equal [target.id], source.outgoing_documents.map(&:id)
      assert_equal [target.id], source.outgoing_documents.map(&:id)
      assert_empty source.unresolved_link_tokens
      assert_equal 1, DocumentLinks::Graph.new([source, target]).as_json.fetch(:edges).length
    ensure
      parser.define_method(:each_streaming, original_each_streaming)
    end
  end

  test "shared JavaScript parsing preserves Ruby character offsets and rejects malformed brackets" do
    source = "😀 [[Target]] [[[Not a link]]] `[[Inline code]]`"
    token = DocumentLinks::Parser.parse(source).sole

    assert_equal "Target", token.title
    assert_equal 2, token.start
    assert_equal 12, token.end
    assert_equal "😀 [[Renamed]] [[[Not a link]]] `[[Inline code]]`",
      DocumentLinks::Parser.rewrite(source, "Target", "Renamed")
  end

  test "link rewriting preserves comments within source tokens" do
    source = "See [[Ta<!-- draft -->rget]] and [[Other]]."

    assert_equal "See [[Ta<!-- draft -->rget]] and [[Renamed]].",
      DocumentLinks::Parser.rewrite(source, "Other", "Renamed")
    assert_equal "See [[<!-- draft -->Renamed]] and [[Other]].",
      DocumentLinks::Parser.rewrite(source, "Target", "Renamed")
  end

  test "link rewriting accepts comments between the opening brackets" do
    source = "[<!-- note -->[Target]]"

    assert_equal "[[<!-- note -->Renamed]]",
      DocumentLinks::Parser.rewrite(source, "Target", "Renamed")
  end

  test "rewriting preserves link titles and only retains recognized comments" do
    rewritten = DocumentLinks::Parser.rewrite("[[Target]<!-- note -->]", "Target", "Renamed")
    assert_equal "Renamed", DocumentLinks::Parser.parse(rewritten).sole.title
    escaped = '[[Target \\<!-- literal -->]]'
    assert_equal "Target \\<!-- literal -->", DocumentLinks::Parser.parse(escaped).sole.title
    assert_equal escaped, DocumentLinks::Parser.rewrite(escaped, "Target", "Renamed")
  end

  test "rewrites only exact document titles outside code" do
    source = "[[Old title]] [[Old title extended]] `[[Old title]]`\n\n```\n[[Old title]]\n```"

    assert_equal "[[New title]] [[Old title extended]] `[[Old title]]`\n\n```\n[[Old title]]\n```",
      DocumentLinks::Parser.rewrite(source, "Old title", "New title")
  end

  test "identifies titles that can round-trip through the bare link syntax" do
    assert DocumentLinks::Parser.linkable_title?("Readable title")
    refute DocumentLinks::Parser.linkable_title?("Title with ]")
    refute DocumentLinks::Parser.linkable_title?("Title with `code`")
    assert_equal ["Readable title"],
      Source::JavascriptRenderer.linkable_document_titles(["Readable title", "", "Title with ]", "Title with `code`"])
  end

  test "renders resolved links and keeps missing links visibly unresolved" do
    target = Document.create!(title: "Target", source: "# Target")

    html = DocumentLinks::Renderer.render("[[Target]] [[Missing]] `[[Target]]`", documents: [target])

    assert_includes html, %(href="/documents/#{target.id}")
    assert_includes html, %(class="document-link unresolved")
    assert_includes html, "<code>[[Target]]</code>"
  end

  test "renders projected Markdown and document links without projecting twice" do
    target = Document.create!(title: "Target", source: "# Target")
    html = DocumentLinks::Renderer.render("<!--visible--> [[Target]]", documents: [target], projected: true)

    assert_includes html, "&lt;!--visible--&gt;"
    assert_includes html, %(href="/documents/#{target.id}")
  end

  test "renders links within the source work's workspace" do
    default_target = Document.create!(title: "Shared target", source: "# Default")
    other_workspace = Workspace.create!(name: "Other workspace", slug: "other-links-#{SecureRandom.hex(6)}")
    other_target = Document.create!(workspace: other_workspace, title: "Shared target", source: "# Other")
    source = Document.create!(title: "Source", source: "[[Shared target]]")

    assert_includes source.preview_html, %(href="/documents/#{default_target.id}")
    refute_includes source.preview_html, %(href="/documents/#{other_target.id}")
  end

  test "preserves backslashes in rendered document titles" do
    title = 'A\\1'
    target = Document.create!(title: title, source: "# Target")

    html = DocumentLinks::Renderer.render("[[#{title}]]", documents: [target])

    assert_includes html, %(data-document-link-title="#{title}")
    assert_includes html, %(>#{title}</a>)
  end

  test "calculates resolved and unresolved context through aliases and document keys" do
    target = Document.create!(title: "Target", source: "# Target")
    target.document_aliases.create!(workspace: target.workspace, alias_name: "theorem")
    source = Document.create!(
      title: "Source",
      source: "[[theorem]] [[document:#{target.document_key}]] [[id:#{target.document_key}]] [[Missing|read this]]"
    )

    assert_equal [target], source.outgoing_documents
    assert_equal ["Missing|read this"], source.unresolved_link_tokens.map(&:title)
    assert_includes target.incoming_backlinks, source
  end

  test "materialized links preserve whitespace that the shared resolver treats as significant" do
    target = Document.create!(title: "Target", source: "# Target")
    padded = Document.create!(title: "Padded", source: "[[ Target ]]")

    assert_empty padded.outgoing_documents
    assert_equal [" Target "], padded.unresolved_link_tokens.map(&:title)
    assert_empty target.incoming_backlinks
    assert_empty DocumentLinks::Graph.new([padded, target]).as_json.fetch(:edges)
  end

  test "materialized omitted links retain each unresolved display label" do
    source = Document.create!(
      title: "Missing references",
      source: Array.new(10_005, "[[Missing|read this]]").join(" ")
    )
    parser = DocumentLinks::Parser.singleton_class
    original_each_streaming = DocumentLinks::Parser.method(:each_streaming)
    parser.define_method(:each_streaming) { |*_args, **_kwargs| raise "large link page reparsed Markdown" }
    begin
      unresolved = source.unresolved_link_tokens
      assert_equal 10_005, unresolved.length
      assert_equal "Missing|read this", unresolved.first.title
      assert_equal "Missing|read this", unresolved.last.title
    ensure
      parser.define_method(:each_streaming, original_each_streaming)
    end
  end

  test "linked context bounds distinct targets and avoids repeated occurrences" do
    source = Document.create!(
      title: "Many references",
      source: Array.new(1_000, "[[Missing|read this]]").join(" ") + " " +
        Array.new(20) { |index| "[[Other #{index.to_s.rjust(2, '0')}]]" }.join(" ")
    )

    context = source.linked_context(limit: 10)

    assert_equal 10, context.fetch(:unresolved).length
    assert_equal context.fetch(:unresolved).sort, context.fetch(:unresolved)
    assert context.fetch(:truncated)
    assert_equal 10, context.fetch(:outgoing).length + context.fetch(:unresolved).length
  end

  test "linked context counts distinct target tokens rather than display labels" do
    labels = Array.new(110) { |index| "[[A target|label #{index.to_s.rjust(3, '0')}]]" }
    source = Document.create!(title: "Label variants", source: (labels + ["[[Z target]]"]).join(" "))

    context = source.linked_context(limit: 2)

    assert_equal 2, context.fetch(:unresolved).length
    assert_equal ["A target|label 000", "Z target"], context.fetch(:unresolved)
    refute context.fetch(:truncated)
  end

  test "clears materialized backlinks when renderer metadata refresh fails" do
    target = Document.create!(title: "Target", source: "# Target")
    source = Document.create!(title: "Source", source: "[[Target]]")

    assert_includes target.reload.incoming_backlinks, source

    renderer = Source::JavascriptRenderer.singleton_class
    original_work_metadata = Source::JavascriptRenderer.method(:work_metadata)
    renderer.define_method(:work_metadata) { |*_args, **_kwargs| raise RuntimeError, "renderer unavailable" }
    begin
      source.update!(source: "No more outgoing links")
    ensure
      renderer.define_method(:work_metadata, original_work_metadata)
    end

    source.reload
    assert_equal 1, source[:derived_metadata_version]
    assert_empty source.outgoing_link_tokens
    assert_empty DocumentLink.where(source_work_id: source.id)
    refute_includes target.reload.incoming_backlinks, source
  end

  test "retains outgoing links when preview metadata fails independently" do
    target = Document.create!(title: "Target", source: "# Target")
    source = Document.create!(title: "Source", source: "[[Target]]")
    renderer = Source::JavascriptRenderer.singleton_class
    original_work_metadata = Source::JavascriptRenderer.method(:work_metadata)
    renderer.define_method(:work_metadata) { |*_args, **_kwargs| raise RuntimeError, "metadata unavailable" }
    begin
      source.update!(source: "Updated prose [[Target]]")
    ensure
      renderer.define_method(:work_metadata, original_work_metadata)
    end

    source.reload
    assert_equal [target], source.outgoing_documents
    assert_includes target.reload.incoming_backlinks, source
  end

  test "over-limit sources clear prior derived preview metadata" do
    source = Document.new(
      title: "Large source",
      kind: "document",
      source: "x" * (Source::JavascriptRenderer::MAX_RENDER_BYTES + 1) + "\n```markdown\n[[Fenced]]\n```\u00a0\n[[Target]]"
    )
    source[:preview_warnings] = '["stale warning"]'
    source[:document_link_tokens] = '[{"title":"Old target","start":0,"end":14}]'
    source[:presentation_card_preview] = '{"slide":{"stale":true}}'
    source[:derived_metadata_version] = 1

    source.send(:materialize_preview_metadata)

    assert_equal 1, source[:derived_metadata_version]
    assert_equal [], source.cached_preview_warnings
    assert_equal ["Target"], source.cached_document_link_tokens.map { |token| token.fetch("title") }
    assert_equal source.source.index("[[Target]]"), source.cached_document_link_tokens.first.fetch("start")
    preview = JSON.parse(source[:presentation_card_preview])
    assert_nil preview["slide"], "an over-limit source must not retain stale structured preview data"
    assert_equal false, preview.fetch("document_link_tokens_omitted"), "fallback parsing retains the small complete link set"
  end

  test "document keys and title aliases remain stable without rewriting canonical source" do
    document = Document.create!(title: "Original title", source: "# Notes\n")
    original_key = document.document_key

    assert_equal "# Notes\n", document.source
    document.update!(title: "Renamed title")
    document.reload

    assert_equal "# Notes\n", document.source
    assert_equal original_key, document.document_key
    assert_equal ["Original title", "Renamed title"], document.aliases.map(&:alias_name)
    assert_equal "Renamed title", document.title
  end

  test "builds directed edges while retaining isolated documents" do
    source = Document.create!(title: "Source", source: "# Source\n\n[[Target]] [[Missing]]")
    target = Document.create!(title: "Target", source: "# Target")
    orphan = Document.create!(title: "Orphan", source: "# Orphan")

    graph = DocumentLinks::Graph.new([source, target, orphan]).as_json

    assert_equal [source.id, target.id, orphan.id], graph[:nodes].map { |node| node[:id] }
    assert_equal [{ source: source.id, target: target.id }], graph[:edges]
  end

  test "the shared graph resolver handles aliases, stable keys, and code consistently" do
    target = Document.create!(title: "Target", source: "# Target")
    target.document_aliases.create!(workspace: target.workspace, alias_name: "theorem")
    source = Document.create!(
      title: "Source",
      source: "[[theorem]] [[document:#{target.document_key}|key]] [[Target]] `[[Inline]]`\n\n```md\n[[Fenced]]\n```"
    )

    graph = DocumentLinks::Graph.new([source, target]).as_json
    html = DocumentLinks::Renderer.render(source.source, documents: [source, target])

    assert_equal [{ source: source.id, target: target.id }], graph[:edges]
    assert_equal target.document_key, graph[:nodes].last[:document_key] || graph[:nodes].last[:documentKey]
    assert_equal 3, html.scan(%(href="/documents/#{target.id}")).length
    assert_equal 3, html.scan('class="document-link"').length
  end

  test "document titles are unique without constraining presentation titles" do
    Document.create!(title: "Shared title", source: "# Notes")
    duplicate = Document.new(title: "Shared title", source: "# Other")
    presentation = Presentation.new(title: "Shared title", source: "# Work")

    refute duplicate.valid?
    assert_includes duplicate.errors[:title], "has already been taken"
    assert presentation.valid?
  end
end
