require "test_helper"

class SourceDocumentTest < ActiveSupport::TestCase
  test "theme_from_source defaults to match without front matter" do
    assert_equal "match", Source::Document.theme_from_source("# Title")
    assert_equal "match", Source::Document.theme_from_source("")
  end

  test "typography_from_source defaults to book without front matter" do
    assert_equal "book", Source::Document.typography_from_source("# Title")
    assert_equal "book", Source::Document.typography_from_source("")
  end

  test "theme_from_source defaults to match when the key is absent" do
    assert_equal "match", Source::Document.theme_from_source("---\ntypography: dark\n---\n# Title")
  end

  test "typography_from_source defaults to book when the key is absent" do
    assert_equal "book", Source::Document.typography_from_source("---\ntheme: dark\n---\n# Title")
  end

  test "theme_from_source strips matching single and double quotes" do
    assert_equal "dark", Source::Document.theme_from_source("---\ntheme: \"dark\"\n---\n# Title")
    assert_equal "light", Source::Document.theme_from_source("---\ntheme: 'light'\n---\n# Title")
    assert_equal "match", Source::Document.theme_from_source("---\ntheme: \"dark\n---\n# Title")
  end

  test "typography_from_source strips matching single and double quotes" do
    assert_equal "modern", Source::Document.typography_from_source("---\ntypography: \"modern\"\n---\n# Title")
    assert_equal "technical", Source::Document.typography_from_source("---\ntypography: 'technical'\n---\n# Title")
    assert_equal "book", Source::Document.typography_from_source("---\ntypography: \"modern\n---\n# Title")
  end

  test "theme_from_source strips a trailing comment introduced by whitespace" do
    assert_equal "dark", Source::Document.theme_from_source("---\ntheme: dark # work theme\n---\n# Title")
    assert_equal "dark", Source::Document.theme_from_source("---\ntheme: \"dark\" # work theme\n---\n# Title")
    assert_equal "dark", Source::Document.theme_from_source("---\ntheme:   dark   \t# work theme\n---\n# Title")
  end

  test "typography_from_source strips a trailing comment introduced by whitespace" do
    assert_equal "modern", Source::Document.typography_from_source("---\ntypography: modern # body text\n---\n# Title")
    assert_equal "modern", Source::Document.typography_from_source("---\ntypography: 'modern' # body text\n---\n# Title")
    assert_equal "modern", Source::Document.typography_from_source("---\ntypography:   modern   \t# body text\n---\n# Title")
  end

  test "style front matter keeps a hash that has no preceding whitespace" do
    assert_equal "match", Source::Document.theme_from_source("---\ntheme: light#x\n---\n# Title")
    assert_equal "match", Source::Document.theme_from_source("---\ntheme: dark#x\n---\n# Title")
    assert_equal "book", Source::Document.typography_from_source("---\ntypography: modern#x\n---\n# Title")
    assert_equal "book", Source::Document.typography_from_source("---\ntypography: book#x\n---\n# Title")
  end

  test "theme_from_source falls back to match outside the theme vocabulary" do
    assert_equal "match", Source::Document.theme_from_source("---\ntheme: unknown\n---\n# Title")
    assert_equal "match", Source::Document.theme_from_source("---\ntheme: book\n---\n# Title")
    assert_equal "match", Source::Document.theme_from_source("---\ntheme: modern\n---\n# Title")
    assert_equal "match", Source::Document.theme_from_source("---\ntheme: technical\n---\n# Title")
    assert_equal "match", Source::Document.theme_from_source("---\ntheme:\n---\n# Title")
    assert_equal "match", Source::Document.theme_from_source("---\ntheme: \"\"\n---\n# Title")
  end

  test "typography_from_source falls back to book outside the typography vocabulary" do
    assert_equal "book", Source::Document.typography_from_source("---\ntypography: unknown\n---\n# Title")
    assert_equal "book", Source::Document.typography_from_source("---\ntypography: light\n---\n# Title")
    assert_equal "book", Source::Document.typography_from_source("---\ntypography: dark\n---\n# Title")
    assert_equal "book", Source::Document.typography_from_source("---\ntypography: match\n---\n# Title")
    assert_equal "book", Source::Document.typography_from_source("---\ntypography:\n---\n# Title")
    assert_equal "book", Source::Document.typography_from_source("---\ntypography: \"\"\n---\n# Title")
  end

  test "theme_from_source keeps the earliest theme key" do
    assert_equal "dark", Source::Document.theme_from_source("---\ntheme: dark\ntheme: light\n---\n# Title")
    assert_equal "light", Source::Document.theme_from_source("---\ntheme: light\ntheme: dark\n---\n# Title")
    assert_equal "match", Source::Document.theme_from_source("---\ntheme: unknown\ntheme: dark\n---\n# Title")
  end

  test "typography_from_source keeps the earliest typography key" do
    assert_equal "book", Source::Document.typography_from_source("---\ntypography: book\ntypography: modern\n---\n# Title")
    assert_equal "modern", Source::Document.typography_from_source("---\ntypography: modern\ntypography: book\n---\n# Title")
    assert_equal "book", Source::Document.typography_from_source("---\ntypography: unknown\ntypography: modern\n---\n# Title")
  end

  test "style keys only match the start of a front matter line" do
    source = "---\ntitle: theme: dark\n---\n# Title"
    assert_equal "match", Source::Document.theme_from_source(source)

    source = "---\ntitle: typography: modern\n---\n# Title"
    assert_equal "book", Source::Document.typography_from_source(source)
  end

  test "style keys outside front matter are ignored" do
    assert_equal "match", Source::Document.theme_from_source("# Title\n\ntheme: dark\n")
    assert_equal "book", Source::Document.typography_from_source("# Title\n\ntypography: modern\n")
  end

  test "style front matter is read before the closing delimiter only" do
    assert_equal "match", Source::Document.theme_from_source("---\ntitle: A\n---\ntheme: dark\n")
    assert_equal "book", Source::Document.typography_from_source("---\ntitle: A\n---\ntypography: modern\n")
  end

  test "style front matter tolerates CRLF line endings" do
    assert_equal "dark", Source::Document.theme_from_source("---\r\ntheme: dark\r\n---\r\n# Title")
    assert_equal "modern", Source::Document.typography_from_source("---\r\ntypography: modern\r\n---\r\n# Title")
  end

  test "oversized source fallbacks preserve bare CR line boundaries" do
    renderer = Source::JavascriptRenderer
    original_limit = renderer.const_get(:MAX_RENDER_BYTES)
    renderer.send(:remove_const, :MAX_RENDER_BYTES)
    renderer.const_set(:MAX_RENDER_BYTES, 16)
    source = "---\relef_aliases: [\"Older title\"]\r---\r# Current title\r" + ("x" * 80)

    assert_equal({ document_key: nil, aliases: ["Older title"] },
      Source::Document.portable_document_link_metadata(source))
    assert_equal "Current title", Source::Document.extract_first_h1(source)
    updated = Source::Document.replace_first_h1(source, "Renamed title")
    assert_includes updated, "# Renamed title\r"
    assert updated.end_with?("x" * 80)
  ensure
    renderer.send(:remove_const, :MAX_RENDER_BYTES) if renderer
    renderer.const_set(:MAX_RENDER_BYTES, original_limit) if renderer && original_limit
  end

  test "source line scanning preserves UTF-8 bytes and mixed line endings" do
    source = "évidence\r\nα\rfinal\n"

    assert_equal ["évidence\r\n", "α\r", "final\n"], Source::Document.each_source_line(source).to_a
  end

  test "chunked portable metadata drains the source after the front matter closes" do
    consumed = []
    chunks = ["---\nelef_aliases: [\"Alias\"]\n---\n".b, "a" * 32, "tail".b]
    source = Enumerator.new do |yielder|
      chunks.each do |chunk|
        consumed << chunk.bytesize
        yielder << chunk
      end
    end

    assert_equal({ document_key: nil, aliases: ["Alias"] }, Source::Document.portable_document_link_metadata_from_chunks(source))
    assert_equal chunks.map(&:bytesize), consumed
  end

  test "chunked portable metadata preserves CRLF and UTF-8 across chunk boundaries" do
    chunks = ["---\r".b, "\nelef_aliases: [\"Caf".b, "\xc3".b, "\xa9\"]\r".b, "\n---\r\nbody".b]

    assert_equal({ document_key: nil, aliases: ["Café"] },
      Source::Document.portable_document_link_metadata_from_chunks(chunks))
  end

  test "chunked portable metadata bounds oversized lines and drains the source" do
    consumed = []
    chunks = ["---\n".b, "elef_aliases: [\"".b, "A".b * 32, "\"]\n---\nbody".b]
    source = Enumerator.new do |yielder|
      chunks.each do |chunk|
        consumed << chunk.bytesize
        yielder << chunk
      end
    end

    stub_const(DocumentLinks::Parser, :MAX_STREAMING_LINE_BYTES, 16) do
      assert_equal({ document_key: nil, aliases: [] },
        Source::Document.portable_document_link_metadata_from_chunks(source))
    end
    assert_equal chunks.map(&:bytesize), consumed

    first_line_chunks = ["x".b * 8, "y".b * 8, "z".b * 8]
    consumed_first_line = []
    first_line_source = Enumerator.new do |yielder|
      first_line_chunks.each do |chunk|
        consumed_first_line << chunk.bytesize
        yielder << chunk
      end
    end
    stub_const(DocumentLinks::Parser, :MAX_STREAMING_LINE_BYTES, 16) do
      assert_equal({ document_key: nil, aliases: [] },
        Source::Document.portable_document_link_metadata_from_chunks(first_line_source))
    end
    assert_equal first_line_chunks.map(&:bytesize), consumed_first_line
  end

  test "style front matter tolerates a byte order mark before the delimiter" do
    assert_equal "dark", Source::Document.theme_from_source("\uFEFF---\ntheme: dark\n---\n# Title")
    assert_equal "modern", Source::Document.typography_from_source("\uFEFF---\ntypography: modern\n---\n# Title")
  end

  test "portable document keys and aliases round-trip in front matter without changing the body" do
    source = "---\r\ntheme: dark\r\n---\r\n# Title\r\n\r\nNotes stay byte-identical.\r\n"
    updated = Source::Document.with_portable_document_link_metadata(
      source,
      document_key: "portable-key",
      aliases: ["Old title", "Café", "Old title"]
    )

    assert_equal({ document_key: "portable-key", aliases: ["Old title", "Café"] },
      Source::Document.portable_document_link_metadata(updated))
    assert_includes updated, "elef_document_key: \"portable-key\"\r\n"
    assert_includes updated, "elef_aliases: [\"Old title\",\"Café\"]\r\n"
    assert updated.end_with?("# Title\r\n\r\nNotes stay byte-identical.\r\n")
  end

  test "malformed portable document metadata is ignored safely" do
    source = "---\nelef_document_key: [invalid\nelef_aliases: nope\n---\n# Notes"

    assert_equal({ document_key: nil, aliases: [] }, Source::Document.portable_document_link_metadata(source))
  end

  test "position_from_block treats center as horizontal-only and parses middle as vertical" do
    pos_center_center = Source::Document.parse(":::align{center center}\n\nBlock").slides.first.blocks.first.position
    assert_equal "center", pos_center_center.horizontal
    assert_equal "top", pos_center_center.vertical
    assert_equal false, pos_center_center.vertical_explicit

    pos_middle_center = Source::Document.parse(":::align{middle center}\n\nBlock").slides.first.blocks.first.position
    assert_equal "center", pos_middle_center.horizontal
    assert_equal "middle", pos_middle_center.vertical
    assert_equal true, pos_middle_center.vertical_explicit

    pos_center_left = Source::Document.parse(":::align{center left}\n\nBlock").slides.first.blocks.first.position
    assert_equal "center", pos_center_left.horizontal
    assert_equal "top", pos_center_left.vertical
    assert_equal false, pos_center_left.vertical_explicit
  end
end
