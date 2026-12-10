require "test_helper"
require "open3"
require "timeout"

class SourceJavascriptRendererTest < ActiveSupport::TestCase
  test "native appearance mutations match Rails front matter byte for byte" do
    ["\n", "\r\n", "\r"].each do |eol|
      body = ["# Café 😀", "", "Unchanged body", ""].join(eol)
      [body, ["---", "author: Andres", "theme: light", "---", body].join(eol)].each do |source|
        %w[theme typography].each do |key|
          [key == "theme" ? "dark" : "technical", ""].each do |value|
            expected = Source::Document.with_front_matter_value(source, key, value.presence)
            actual = Source::JavascriptRenderer.context.call("ElefRenderer.withAppearanceValue", source, key, value)
            assert_equal expected, actual, "#{key} must preserve source bytes and #{eol.inspect} endings"
          end
        end
      end
    end
  end

  test "shared comment projection batches sources and preserves literal code examples" do
    sources = ["<!-- hidden -->Visible", "```markdown\n<!-- literal -->\n```"]

    assert_equal ["Visible", sources.last], Source::JavascriptRenderer.omit_markdown_comments_many(sources)
  end

  test "presentation blocks can render already-projected Markdown without reclassifying its text" do
    projected = "<!--visible-->"

    assert_equal "", Source::JavascriptRenderer.render(projected, bare: true)
    assert_equal "<p>&lt;!--visible--&gt;</p>\n",
      Source::JavascriptRenderer.render(projected, bare: true, projected: true)
  end

  test "comment projection failures do not discard valid fields in the same batch" do
    projected = Source::JavascriptRenderer.context.call(
      "ElefRenderer.omitMarkdownCommentsMany",
      ["<!-- hidden -->Visible", nil, "plain"]
    )

    assert_equal ["Visible", "", "plain"], projected
  end

  test "comment projection batches keep each combined input under its byte budget" do
    sources = ["unchanged", "<!--a-->", "<!--b-->", "also unchanged", "<!--c-->"]
    batches = []

    Source::JavascriptRenderer.send(:each_comment_projection_batch, [1, 2, 4], sources, max_bytes: 16) do |batch|
      batches << batch
    end

    assert_equal [[1, 2], [4]], batches
  end

  INPUTS = JSON.parse(Rails.root.join("test/javascript/fixtures/renderer-inputs.json").read).freeze
  OUTPUTS = JSON.parse(Rails.root.join("test/javascript/fixtures/renderer-outputs.json").read).freeze

  INPUTS.each_with_index do |fixture, index|
    test "MiniRacer exact fixture #{fixture.fetch('name')}" do
      input = fixture.fetch("input")
      expected = OUTPUTS.fetch(index)
      assert_equal fixture.fetch("name"), expected.fetch("name")
      media_map = input.fetch("mediaMap", {})
      resolver = lambda do |identifier|
        media = media_map[identifier] || media_map["elef-asset:#{identifier}"]
        [media.fetch("src"), media.fetch("contentType")] if media
      end
      assert_equal expected.fetch("blockHtml"), Source::JavascriptRenderer.render(
        input.fetch("source"),
        media_resolver: resolver,
        allow_remote_media: input["allowRemoteMedia"] == true
      )
      actual = Source::JavascriptRenderer.editor_preview(
        input.fetch("source"), kind: input.fetch("kind"), title: input.fetch("title"),
        work_id: input.fetch("workId", ""),
        media_resolver: resolver,
        document_nodes: input.fetch("documentNodes", []),
        style: input.fetch("style", {}), margin_settings: input.fetch("marginSettings", {}),
        allow_remote_media: input["allowRemoteMedia"] == true
      )
      assert_equal expected.fetch("preview"), actual.deep_stringify_keys
    end
  end

  test "thread contexts isolate concurrent render inputs and are reused only in their owning thread" do
    contexts = 4.times.map do |number|
      Thread.new do
        first_context = Source::JavascriptRenderer.context
        20.times do |iteration|
          source = "# Thread #{number}, render #{iteration}\n\n$x^2$"
          html = Source::JavascriptRenderer.render(source)
          raise "cross-thread renderer output" unless html.include?("<h1>Thread #{number}, render #{iteration}</h1>")
          raise "context was not reused" unless first_context.equal?(Source::JavascriptRenderer.context)
        end
        first_context
      ensure
        first_context&.dispose
        Thread.current.thread_variable_set(Source::JavascriptRenderer::CONTEXT_KEY, nil)
        Thread.current.thread_variable_set(Source::JavascriptRenderer::CONTEXT_PID_KEY, nil)
      end
    end.map(&:value)
    assert_equal 4, contexts.map(&:object_id).uniq.length
  end

  test "Puma-style preload disposal and worker fork create fresh contexts and render concurrently" do
    output = nil
    status = nil
    Open3.popen2e(RbConfig.ruby, Rails.root.join("test/support/renderer_fork_probe.rb").to_s, pgroup: true) do |stdin, stdout, child|
      stdin.close
      begin
        Timeout.timeout(45) { output = stdout.read; status = child.value }
      rescue Timeout::Error
        Process.kill("KILL", -child.pid)
        flunk "Renderer worker fork probe timed out"
      end
    end
    assert status.success?, output
    assert_includes output, "renderer worker fork probe passed"
  end

  test "all renderer entry points bound the source size before evaluating JavaScript" do
    source = "x" * (Source::JavascriptRenderer::MAX_RENDER_BYTES + 1)
    commented_source = "<!--" + source
    assert_raises(ArgumentError) { Source::JavascriptRenderer.render(source) }
    assert_raises(ArgumentError) { Source::JavascriptRenderer.render_art_block(source) }
    assert_raises(ArgumentError) { Source::JavascriptRenderer.document_link_tokens(source) }
    assert_raises(ArgumentError) { Source::JavascriptRenderer.resolve_art_bindings(source) }
    assert_raises(ArgumentError) { Source::JavascriptRenderer.omit_markdown_comments_many([commented_source]) }
    assert_raises(ArgumentError) { Source::JavascriptRenderer.editor_map(source, source_name: "Large", mode: :document) }
    assert_raises(ArgumentError) { Source::JavascriptRenderer.work_structure(source, source_name: "Large", mode: :document) }
    assert_raises(ArgumentError) { Source::JavascriptRenderer.work_metadata(source, source_name: "Large", mode: :document) }
    assert_raises(ArgumentError) { Source::JavascriptRenderer.editor_preview(source, kind: :document, title: "Large") }
    assert_raises(ArgumentError) { Source::JavascriptRenderer.read_style(source) }
    assert_raises(ArgumentError) { Source::JavascriptRenderer.style_overrides(source) }
    assert_raises(ArgumentError) { Source::JavascriptRenderer.with_front_matter_value(source, "theme", "dark") }
    assert_raises(ArgumentError) { Source::JavascriptRenderer.portable_document_link_metadata(source) }
    assert_raises(ArgumentError) { Source::JavascriptRenderer.first_heading(source) }
    assert_raises(ArgumentError) { Source::JavascriptRenderer.front_matter_has_key?(source, "theme") }
    assert_raises(ArgumentError) { Source::JavascriptRenderer.replace_first_heading(source, "Large") }
    assert_raises(ArgumentError) { Source::JavascriptRenderer.source_anchor_lines(source) }
    assert_raises(ArgumentError) do
      Source::JavascriptRenderer.document_graph([{ source: source }])
    end
  end

  test "work metadata returns compact search headings without per-heading offset objects" do
    metadata = Source::JavascriptRenderer.work_metadata(
      "# First\n\n## Second\n",
      source_name: "Headings",
      mode: :document
    )

    assert_equal "# First\n## Second", metadata.fetch(:searchHeadings)
    assert_not metadata.key?(:searchHeadingLines)
  end

  test "V8 out of memory and termination errors dispose and clear the thread context" do
    fake_context = Class.new do
      attr_reader :disposed

      def initialize(error)
        @error = error
      end

      def call(*)
        raise @error
      end

      def dispose
        @disposed = true
      end
    end

    [MiniRacer::V8OutOfMemoryError.new("out of memory"), MiniRacer::ScriptTerminatedError.new("terminated")].each do |error|
      context = fake_context.new(error)
      Thread.current.thread_variable_set(Source::JavascriptRenderer::CONTEXT_KEY, context)
      Thread.current.thread_variable_set(Source::JavascriptRenderer::CONTEXT_PID_KEY, Process.pid)

      assert_raises(error.class) { Source::JavascriptRenderer.send(:call_renderer, "test") }
      assert context.disposed
      assert_nil Thread.current.thread_variable_get(Source::JavascriptRenderer::CONTEXT_KEY)
      assert_nil Thread.current.thread_variable_get(Source::JavascriptRenderer::CONTEXT_PID_KEY)
    end
  ensure
    Thread.current.thread_variable_set(Source::JavascriptRenderer::CONTEXT_KEY, nil)
    Thread.current.thread_variable_set(Source::JavascriptRenderer::CONTEXT_PID_KEY, nil)
  end
end
