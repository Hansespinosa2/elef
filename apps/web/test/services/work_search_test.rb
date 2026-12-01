require "test_helper"

class WorkSearchTest < ActiveSupport::TestCase
  setup do
    @workspace = Workspace.default
    @other_workspace = Workspace.create!(name: "Other", slug: "other-workspace-#{SecureRandom.hex(4)}")
  end

  test "returns empty array for blank or whitespace query" do
    assert_empty WorkSearch.call("", workspace: @workspace)
    assert_empty WorkSearch.call("   ", workspace: @workspace)
    assert_empty WorkSearch.call(nil, workspace: @workspace)
    assert_empty WorkSearch.call('""', workspace: @workspace)
  end

  test "finds works by title, alias, heading, and content" do
    doc_title = Document.create!(workspace: @workspace, title: "Quantum Computing Basics", source: "# Intro\n\nOverview")
    doc_alias = Document.create!(workspace: @workspace, title: "Complex Analysis", source: "# Functions\n\nDerivatives")
    doc_alias.document_aliases.create!(workspace: @workspace, alias_name: "residue-calculus")
    doc_heading = Document.create!(workspace: @workspace, title: "Physics Notes", source: "# Classical Mechanics\n\nMotion equations")
    doc_content = Document.create!(workspace: @workspace, title: "Lab Journal", source: "# Entry 1\n\nObserved extraordinary fluorescence under UV")

    title_results = WorkSearch.call("Quantum", workspace: @workspace)
    assert_equal 1, title_results.length
    assert_equal doc_title.id, title_results.first[:id]
    assert_equal "title", title_results.first[:matched_in]

    alias_results = WorkSearch.call("residue", workspace: @workspace)
    assert_equal 1, alias_results.length
    assert_equal doc_alias.id, alias_results.first[:id]
    assert_equal "alias", alias_results.first[:matched_in]

    heading_results = WorkSearch.call("Classical Mechanics", workspace: @workspace)
    assert_equal 1, heading_results.length
    assert_equal doc_heading.id, heading_results.first[:id]
    assert_equal "heading", heading_results.first[:matched_in]

    content_results = WorkSearch.call("fluorescence", workspace: @workspace)
    assert_equal 1, content_results.length
    assert_equal doc_content.id, content_results.first[:id]
    assert_equal "content", content_results.first[:matched_in]
    assert_includes content_results.first[:context], "fluorescence"
  end

  test "supports quoted phrase search and matches across line breaks" do
    doc = Document.create!(workspace: @workspace, title: "Survey Notes", source: "# Survey\n\nA memorable\nphrase from field research.")

    results = WorkSearch.call('"memorable phrase"', workspace: @workspace)
    assert_equal 1, results.length
    assert_equal doc.id, results.first[:id]
  end

  test "does not index hidden Markdown comments but still searches code examples" do
    doc = Document.create!(
      workspace: @workspace,
      title: "Draft Notes",
      source: "# Visible\n\n<!--\n# HiddenHeadingToken\n\nConfidentialBodyToken\n-->\n\n```markdown\n<!-- CodeExampleToken -->\n```"
    )
    titled_doc = Document.create!(
      workspace: @workspace,
      title: "VisibleTitle <!-- HiddenTitleToken -->",
      source: "# VisibleTitle <!-- HiddenTitleToken -->"
    )

    assert_empty WorkSearch.call("HiddenHeadingToken", workspace: @workspace)
    assert_empty WorkSearch.call("ConfidentialBodyToken", workspace: @workspace)
    assert_empty WorkSearch.call("HiddenTitleToken", workspace: @workspace)
    visible_title = WorkSearch.call("VisibleTitle", workspace: @workspace).find { |result| result[:id] == titled_doc.id }
    assert_equal "VisibleTitle", visible_title[:title]
    result = WorkSearch.call("CodeExampleToken", workspace: @workspace).sole
    assert_equal doc.id, result[:id]
    assert_includes result[:context], "CodeExampleToken"
  end

  test "projects each document alias independently before searching" do
    work = Document.create!(workspace: @workspace, title: "Alias Owner", source: "# Alias Owner")
    work.document_aliases.create!(workspace: @workspace, alias_name: "<!--")
    work.document_aliases.create!(workspace: @workspace, alias_name: "Needle --> Omega")

    results = WorkSearch.call("Needle", workspace: @workspace, type: "document")

    assert_equal [work.id], results.map { |result| result[:id] }
    assert_equal "alias", results.first[:matched_in]
  end

  test "an oversized commented source does not abort unrelated search results" do
    search = WorkSearch.new("", workspace: @workspace, limit: WorkSearch::DEFAULT_LIMIT, type: nil)

    assert_equal ["", "visible"], search.send(:searchable_markdown, ["<!-- #{"x" * 20}", "visible"], max_bytes: 10)
  end

  test "comment projection keeps later supported fields after a large earlier source" do
    search = WorkSearch.new("", workspace: @workspace, limit: WorkSearch::DEFAULT_LIMIT, type: nil)
    first = "<!-- #{'x' * (9 * 1024 * 1024)} -->"
    later = "<!-- hidden -->later-visible"
    renderer_method = Source::JavascriptRenderer.method(:omit_markdown_comments_many)
    projected_inputs = nil
    Source::JavascriptRenderer.define_singleton_method(:omit_markdown_comments_many) do |sources|
      projected_inputs = sources
      ["", "later-visible"]
    end
    begin
      assert_equal ["", "later-visible"], search.send(:searchable_markdown, [first, later])
      assert_equal [first, later], projected_inputs
    ensure
      Source::JavascriptRenderer.define_singleton_method(:omit_markdown_comments_many, &renderer_method)
    end
  end

  test "search projects comment-bearing sources before matching visible content" do
    title_match = Document.create!(workspace: @workspace, title: "ProjectionNeedle", source: "<!-- TitleOnlyHidden -->")
    hidden_source_match = Document.create!(workspace: @workspace, title: "Unrelated title", source: "<!-- ProjectionNeedle hidden -->")
    visible_source_match = Document.create!(workspace: @workspace, title: "Another title", source: "Visible ProjectionNeedle")
    comment_spliced_match = Document.create!(workspace: @workspace, title: "Spliced title", source: "Visible<!-- draft -->Needle")
    impossible_source = Document.create!(workspace: @workspace, title: "No match", source: "<!-- OtherHiddenText -->")

    renderer_method = Source::JavascriptRenderer.method(:omit_markdown_comments_many)
    projection_inputs = []
    Source::JavascriptRenderer.define_singleton_method(:omit_markdown_comments_many) do |sources|
      projection_inputs.concat(sources)
      renderer_method.call(sources)
    end
    begin
      results = WorkSearch.call("ProjectionNeedle", workspace: @workspace)
      title_query_projection_inputs = projection_inputs.dup
      spliced_results = WorkSearch.call("VisibleNeedle", workspace: @workspace)

      assert_equal [title_match.id, visible_source_match.id].sort, results.map { |result| result[:id] }.sort
      assert_equal [comment_spliced_match.id], spliced_results.map { |result| result[:id] }
      assert_includes projection_inputs, "<!-- ProjectionNeedle hidden -->"
      assert_includes projection_inputs, "Visible<!-- draft -->Needle"
      assert_includes projection_inputs, "<!-- OtherHiddenText -->"
      refute_includes title_query_projection_inputs, "<!-- TitleOnlyHidden -->"
      refute_includes results.map { |result| result[:id] }, hidden_source_match.id
      refute_includes results.map { |result| result[:id] }, impossible_source.id
    ensure
      Source::JavascriptRenderer.define_singleton_method(:omit_markdown_comments_many, &renderer_method)
    end
  end

  test "search projects comment-bearing sources in bounded batches" do
    65.times do |index|
      Document.create!(
        workspace: @workspace,
        title: "Batch work #{index}",
        source: "<!-- hidden -->ChunkedProjectionNeedle"
      )
    end

    renderer_method = Source::JavascriptRenderer.method(:omit_markdown_comments_many)
    batch_sizes = []
    Source::JavascriptRenderer.define_singleton_method(:omit_markdown_comments_many) do |sources|
      batch_sizes << sources.length
      renderer_method.call(sources)
    end
    begin
      results = WorkSearch.call("ChunkedProjectionNeedle", workspace: @workspace, limit: 30)

      assert_equal 65, batch_sizes.sum
      assert batch_sizes.all? { |size| size <= WorkSearch::MAX_SOURCE_PROJECTION_BATCH_COUNT }
      assert_equal 30, results.length
      assert results.all? { |result| result[:matched_in] == "content" }
    ensure
      Source::JavascriptRenderer.define_singleton_method(:omit_markdown_comments_many, &renderer_method)
    end
  end

  test "search projects aliases in bounded batches across candidate works" do
    65.times do |index|
      work = Document.create!(workspace: @workspace, title: "Alias batch work #{index}", source: "No match")
      work.document_aliases.create!(
        workspace: @workspace,
        alias_name: "<!-- hidden -->ChunkedAliasProjectionNeedle #{index}"
      )
    end

    renderer_method = Source::JavascriptRenderer.method(:omit_markdown_comments_many)
    batch_sizes = []
    Source::JavascriptRenderer.define_singleton_method(:omit_markdown_comments_many) do |sources|
      batch_sizes << sources.length
      renderer_method.call(sources)
    end
    begin
      results = WorkSearch.call("ChunkedAliasProjectionNeedle", workspace: @workspace, limit: 30)

      assert_equal 65, batch_sizes.sum
      assert batch_sizes.all? { |size| size <= 64 }
      assert_equal 30, results.length
      assert results.all? { |result| result[:matched_in] == "alias" }
    ensure
      Source::JavascriptRenderer.define_singleton_method(:omit_markdown_comments_many, &renderer_method)
    end
  end

  test "search projection joins text across removed comment-only list items" do
    doc = Document.create!(workspace: @workspace, title: "Separated Notes", source: "Alpha\n- <!-- note -->\nBeta")

    results = WorkSearch.call('"Alpha Beta"', workspace: @workspace)

    assert_equal [doc.id], results.map { |result| result[:id] }
  end

  test "search projection joins text across spaced comment-only quote lines" do
    doc = Document.create!(workspace: @workspace, title: "Quoted Notes", source: "Alpha\n>  <!-- note -->\nBeta")

    results = WorkSearch.call('"Alpha Beta"', workspace: @workspace)

    assert_equal [doc.id], results.map { |result| result[:id] }
  end

  test "search projection joins text across comment-only quote lines with lone CR endings" do
    doc = Document.create!(workspace: @workspace, title: "Quoted Notes", source: "Alpha\r>  <!-- note -->\rBeta")

    results = WorkSearch.call('"Alpha Beta"', workspace: @workspace)

    assert_equal [doc.id], results.map { |result| result[:id] }
  end

  test "search finds text around an escaped opener before a real hidden span" do
    doc = Document.create!(
      workspace: @workspace,
      title: "Escaped Note",
      source: "\\<!-- literal --> and<!-- hidden -->secret"
    )

    results = WorkSearch.call('"literal --> andsecret"', workspace: @workspace)

    assert_equal [doc.id], results.map { |result| result[:id] }
  end

  test "search finds visible inline-code text before a real hidden span" do
    doc = Document.create!(
      workspace: @workspace,
      title: "TitleNeedle",
      source: "`<!-- literal --> and`<!-- hidden -->secret"
    )

    results = WorkSearch.call('TitleNeedle "literal --> and`secret"', workspace: @workspace)

    assert_equal [doc.id], results.map { |result| result[:id] }
  end

  test "a failed later projection batch does not discard an earlier projected match" do
    search = WorkSearch.new("", workspace: @workspace, limit: WorkSearch::DEFAULT_LIMIT, type: nil)
    renderer_method = Source::JavascriptRenderer.method(:omit_markdown_comments_many)
    Source::JavascriptRenderer.define_singleton_method(:omit_markdown_comments_many) do |sources|
      raise "projection failed" if sources.any? { |source| source.include?("fail") }

      sources.map { |source| source.include?("keep") ? "kept result" : "" }
    end
    begin
      assert_equal ["kept result", "", "visible"], search.send(
        :searchable_markdown,
        ["<!-- keep -->", "<!-- fail -->", "visible"],
        max_batch_bytes: 10
      )
    ensure
      Source::JavascriptRenderer.define_singleton_method(:omit_markdown_comments_many, &renderer_method)
    end
  end

  test "search aliases are projected in bounded batches" do
    search = WorkSearch.new("", workspace: @workspace, limit: WorkSearch::DEFAULT_LIMIT, type: nil)
    renderer_method = Source::JavascriptRenderer.method(:omit_markdown_comments_many)
    observed_batches = []
    Source::JavascriptRenderer.define_singleton_method(:omit_markdown_comments_many) do |sources|
      observed_batches << sources.sum { |source| source.bytesize }
      sources
    end
    projected = []
    begin
      search.send(:each_searchable_markdown_batch, ["<!--a-->", "<!--b-->", "<!--c-->"],
        max_bytes: 20, max_batch_bytes: 16) { |value| projected << value }
    ensure
      Source::JavascriptRenderer.define_singleton_method(:omit_markdown_comments_many, &renderer_method)
    end

    assert_equal ["<!--a-->", "<!--b-->", "<!--c-->"], projected
    assert_equal [16, 8], observed_batches
  end

  test "search alias projection batches have a maximum item count" do
    search = WorkSearch.new("", workspace: @workspace, limit: WorkSearch::DEFAULT_LIMIT, type: nil)
    renderer_method = Source::JavascriptRenderer.method(:omit_markdown_comments_many)
    observed_counts = []
    Source::JavascriptRenderer.define_singleton_method(:omit_markdown_comments_many) do |sources|
      observed_counts << sources.length
      sources
    end
    begin
      search.send(:each_searchable_markdown_batch, Array.new(130, "<!--x-->"), max_batch_bytes: 10_000) { |_value| }
    ensure
      Source::JavascriptRenderer.define_singleton_method(:omit_markdown_comments_many, &renderer_method)
    end

    assert_equal [64, 64, 2], observed_counts
  end

  test "large comment-free aliases remain searchable through bounded chunks" do
    work = Document.create!(workspace: @workspace, title: "Large alias owner", source: "No match")
    alias_record = work.document_aliases.create!(workspace: @workspace, alias_name: "Needle#{' suffix' * 100}")
    entry = { work: work, normalized_title: "large alias owner", alias_contexts: [nil] }
    search = WorkSearch.new("Needle", workspace: @workspace, limit: WorkSearch::DEFAULT_LIMIT, type: nil)
    chunk_queries = []
    subscription = ActiveSupport::Notifications.subscribe("sql.active_record") do |_name, _start, _finish, _id, payload|
      sql = payload[:sql].to_s
      alias_id_bound = Array(payload[:binds]).any? do |bind|
        bind.respond_to?(:value_before_type_cast) && bind.value_before_type_cast.to_i == alias_record.id
      end
      chunk_queries << sql if alias_id_bound && sql.match?(/substring\(alias_name from \d+ for 5\)/i)
    end

    begin
      search.send(:project_aliases, { work.id => entry }, ["needle"], max_render_bytes: 8, max_batch_bytes: 8, max_scan_characters: 5)
    ensure
      ActiveSupport::Notifications.unsubscribe(subscription)
    end

    assert_match(/Needle/, entry[:alias_contexts].first)
    assert_equal 2, chunk_queries.length
  end

  test "multi-clause streaming search uses title context when another clause matches source" do
    work = Document.create!(workspace: @workspace, title: "Needle title", source: "Visible source")
    search = WorkSearch.new("", workspace: @workspace, limit: WorkSearch::DEFAULT_LIMIT, type: nil)
    source_matches = {
      field_matches: [:content, nil],
      contexts: ["Visible source", nil]
    }

    score, matched_in, context = search.send(
      :score_work,
      work,
      ["visible", "needle"],
      work.title,
      [nil, nil],
      "",
      source_matches
    )

    assert_equal 160, score
    assert_equal "title", matched_in
    assert_match(/Needle/, context)
  end

  test "oversized comment-bearing sources still search visible fenced code" do
    source = "<!-- visible note -->\n```text\n<!-- SearchableCodeToken -->\n```\n"
    work = Document.create!(workspace: @workspace, title: "Large fenced source", source: source)
    search = WorkSearch.new("", workspace: @workspace, limit: WorkSearch::DEFAULT_LIMIT, type: nil)
    entry = { work: work, title: work.title, alias_contexts: [nil] }
    matches = []

    search.send(:project_sources, [entry], ["searchablecodetoken"], lambda do |_work, _title, _aliases, _source, source_matches|
      matches << source_matches
    end, max_render_bytes: 10, max_batch_bytes: 8, max_source_scan_characters: 7)

    score, matched_in, context = search.send(
      :score_work,
      work,
      ["searchablecodetoken"],
      work.title,
      [nil],
      "",
      matches.first
    )
    assert_equal 40, score
    assert_equal "content", matched_in
    assert_match(/SearchableCodeToken/, context)
  end

  test "fenced code inside a source comment is not searchable by oversized-source scanning" do
    source = "<!-- hidden note\n```text\nHiddenCodeToken\n```\n-->\n"
    work = Document.create!(workspace: @workspace, title: "Large commented source", source: source)
    search = WorkSearch.new("", workspace: @workspace, limit: WorkSearch::DEFAULT_LIMIT, type: nil)
    entry = { work: work, title: work.title, alias_contexts: [nil] }
    matches = []

    search.send(:project_sources, [entry], ["hiddencodetoken"], lambda do |_work, _title, _aliases, _source, source_matches|
      matches << source_matches
    end, max_render_bytes: 10, max_batch_bytes: 8, max_source_scan_characters: 7)

    assert_equal [0, nil, nil], search.send(
      :score_work,
      work,
      ["hiddencodetoken"],
      work.title,
      [nil],
      "",
      matches.first
    )
  end

  test "fenced search phrases do not bridge separate code blocks" do
    work = Document.create!(
      workspace: @workspace,
      title: "Separated code blocks",
      source: "<!-- note -->\n```text\nAlpha\n```\nVisible prose\n```text\nBeta\n```\n"
    )
    search = WorkSearch.new("", workspace: @workspace, limit: WorkSearch::DEFAULT_LIMIT, type: nil)

    matches = search.send(:stream_fenced_code_matches, work.id, work.source.length, ["alpha beta"], chunk_characters: 7)

    assert_equal [nil], matches[:field_matches]
    assert_equal [nil], matches[:contexts]
  end

  test "oversized fenced search recognizes blockquote and list code fences" do
    source = "<!-- note -->\n> ```text\n> QuotedCodeToken\n> ```\n- ```text\n  ListedCodeToken\n  ```\n"
    work = Document.create!(workspace: @workspace, title: "Container code", source: source)
    search = WorkSearch.new("", workspace: @workspace, limit: WorkSearch::DEFAULT_LIMIT, type: nil)

    matches = search.send(
      :stream_fenced_code_matches,
      work.id,
      source.length,
      ["quotedcodetoken", "listedcodetoken"],
      chunk_characters: 7
    )

    assert_equal [:content, :content], matches[:field_matches]
    assert_match(/QuotedCodeToken/, matches[:contexts][0])
    assert_match(/ListedCodeToken/, matches[:contexts][1])
  end

  test "oversized fenced search handles lone CR line endings" do
    source = "<!-- note -->\r```text\rCrOnlyCodeToken\r```\r"
    work = Document.create!(workspace: @workspace, title: "CR fenced code", source: source)
    search = WorkSearch.new("", workspace: @workspace, limit: WorkSearch::DEFAULT_LIMIT, type: nil)

    matches = search.send(:stream_fenced_code_matches, work.id, source.length, ["cronlycodetoken"], chunk_characters: 7)

    assert_equal [:content], matches[:field_matches]
    assert_match(/CrOnlyCodeToken/, matches[:contexts][0])
  end

  test "nested list fence closure does not expose a following hidden comment" do
    source = "<!-- trigger -->\n- outer\n  - ```text\n    CodeToken\n    ```\n  - item\n  <!-- HiddenToken -->\n"
    work = Document.create!(workspace: @workspace, title: "Nested list code", source: source)
    search = WorkSearch.new("", workspace: @workspace, limit: WorkSearch::DEFAULT_LIMIT, type: nil)

    matches = search.send(:stream_fenced_code_matches, work.id, source.length, ["codetoken", "hiddentoken"], chunk_characters: 7)

    assert_equal [:content, nil], matches[:field_matches]
    assert_match(/CodeToken/, matches[:contexts][0])
    assert_nil matches[:contexts][1]
  end

  test "indented fence-like code does not expose a following hidden comment" do
    source = "<!-- trigger -->\n- outer\n  - inner\n    ```text\n    CodeToken\n    ```\n  <!-- HiddenToken -->\n"
    work = Document.create!(workspace: @workspace, title: "Indented nested code", source: source)
    search = WorkSearch.new("", workspace: @workspace, limit: WorkSearch::DEFAULT_LIMIT, type: nil)

    matches = search.send(:stream_fenced_code_matches, work.id, source.length, ["codetoken", "hiddentoken"], chunk_characters: 7)

    assert_equal [:content, nil], matches[:field_matches]
    assert_match(/CodeToken/, matches[:contexts][0])
    assert_nil matches[:contexts][1]
  end

  test "oversized fenced search recognizes list fences nested in blockquotes" do
    source = "<!-- trigger -->\n> - outer\n>   - inner\n>     ```text\n>     CodeToken\n>     ```\n>     <!-- HiddenToken -->\n"
    work = Document.create!(workspace: @workspace, title: "Quoted nested list code", source: source)
    search = WorkSearch.new("", workspace: @workspace, limit: WorkSearch::DEFAULT_LIMIT, type: nil)

    matches = search.send(:stream_fenced_code_matches, work.id, source.length, ["codetoken", "hiddentoken"], chunk_characters: 7)

    assert_equal [:content, nil], matches[:field_matches]
    assert_match(/CodeToken/, matches[:contexts][0])
    assert_nil matches[:contexts][1]
  end

  test "oversized commented source is screened before its text is selected" do
    work = Document.create!(workspace: @workspace, title: "Bounded source", source: "<!-- concealed --> needle")
    search = WorkSearch.new("", workspace: @workspace, limit: WorkSearch::DEFAULT_LIMIT, type: nil)
    entry = {
      work: work,
      title: work.title,
      alias_contexts: []
    }
    selected_source_queries = []
    subscription = ActiveSupport::Notifications.subscribe("sql.active_record") do |_name, _start, _finish, _id, payload|
      sql = payload[:sql].to_s
      selected_source_queries << sql if sql.match?(/SELECT .*FROM "works"/i) && sql.match?(/"works"\."source"/i)
    end
    screened_sources = []
    begin
      search.send(:project_sources, [entry], ["needle"], lambda do |_work, _title, _aliases, source, _matches|
        screened_sources << source
      end, max_render_bytes: 10, max_batch_bytes: 100)
    ensure
      ActiveSupport::Notifications.unsubscribe(subscription)
    end

    assert_equal [""], screened_sources
    assert_empty selected_source_queries
  end

  test "comment-free sources remain searchable above the projection size limit" do
    source = "# VisibleSourceAboveLimit\nTail"
    work = Document.create!(workspace: @workspace, title: "Bounded source", source: source)
    search = WorkSearch.new("", workspace: @workspace, limit: WorkSearch::DEFAULT_LIMIT, type: nil)
    entry = { work: work, title: work.title, alias_contexts: [] }
    searched = []

    search.send(:project_sources, [entry], ["visiblesourceabovelimit"], lambda do |_work, _title, _aliases, value, matches|
      searched << [value, matches]
    end, max_render_bytes: 10, max_batch_bytes: 5, max_source_scan_characters: 8)

    score, matched_in, context = search.send(
      :score_work,
      work,
      ["visiblesourceabovelimit"],
      work.title,
      [],
      searched.first&.first,
      searched.first&.last
    )
    assert_equal "", searched.first&.first
    assert_equal 75, score
    assert_equal "heading", matched_in
    assert_includes context, "VisibleSourceAboveLimit"
  end

  test "a comment projection failure skips only comment-bearing fields" do
    search = WorkSearch.new("", workspace: @workspace, limit: WorkSearch::DEFAULT_LIMIT, type: nil)

    renderer_method = Source::JavascriptRenderer.method(:omit_markdown_comments_many)
    Source::JavascriptRenderer.define_singleton_method(:omit_markdown_comments_many) do |_sources|
      raise "projection failed"
    end
    begin
      assert_equal ["", "visible"], search.send(:searchable_markdown, ["<!-- private -->", "visible"])
    ensure
      Source::JavascriptRenderer.define_singleton_method(:omit_markdown_comments_many, &renderer_method)
    end
  end

  test "ignores diacritics and case when matching" do
    doc = Document.create!(workspace: @workspace, title: "Café au Lait Report", source: "# Résumé\n\nNotes from Zürich")

    assert_equal [doc.id], WorkSearch.call("cafe", workspace: @workspace).map { |r| r[:id] }
    assert_equal [doc.id], WorkSearch.call("resume", workspace: @workspace).map { |r| r[:id] }
    assert_equal [doc.id], WorkSearch.call("zurich", workspace: @workspace).map { |r| r[:id] }
    assert_equal [doc.id], WorkSearch.call("CAFÉ", workspace: @workspace).map { |r| r[:id] }
  end

  test "requires all clauses to match at least one field" do
    Document.create!(workspace: @workspace, title: "Alpha Beta", source: "# Gamma\n\nDelta")

    assert_equal 1, WorkSearch.call("Alpha Delta", workspace: @workspace).length
    assert_empty WorkSearch.call("Alpha Epsilon", workspace: @workspace)
  end

  test "ranks title matches higher than aliases, headings, and content" do
    doc_content = Document.create!(workspace: @workspace, title: "General Notes", source: "# Section\n\nRankTerm here")
    doc_heading = Document.create!(workspace: @workspace, title: "Outline", source: "# RankTerm\n\nBody")
    doc_alias = Document.create!(workspace: @workspace, title: "Reference Sheet", source: "# Ref\n\nBody")
    doc_alias.document_aliases.create!(workspace: @workspace, alias_name: "RankTerm")
    doc_title = Document.create!(workspace: @workspace, title: "RankTerm Guide", source: "# Details\n\nBody")

    results = WorkSearch.call("RankTerm", workspace: @workspace)
    assert_equal [doc_title.id, doc_alias.id, doc_heading.id, doc_content.id], results.map { |r| r[:id] }
    assert_operator results[0][:score], :>, results[1][:score]
    assert_operator results[1][:score], :>, results[2][:score]
    assert_operator results[2][:score], :>, results[3][:score]
  end

  test "filters by work type using singular or plural names" do
    doc = Document.create!(workspace: @workspace, title: "Shared Topic Doc", source: "# Source\n\nContent")
    pres = Presentation.create!(workspace: @workspace, title: "Shared Topic Work", source: "# Source\n\nContent")

    assert_equal 2, WorkSearch.call("Shared Topic", workspace: @workspace).length
    assert_equal [doc.id], WorkSearch.call("Shared Topic", workspace: @workspace, type: "document").map { |r| r[:id] }
    assert_equal [doc.id], WorkSearch.call("Shared Topic", workspace: @workspace, type: "documents").map { |r| r[:id] }
    assert_equal [pres.id], WorkSearch.call("Shared Topic", workspace: @workspace, type: "presentation").map { |r| r[:id] }
    assert_equal [pres.id], WorkSearch.call("Shared Topic", workspace: @workspace, type: "presentations").map { |r| r[:id] }
    assert_equal 2, WorkSearch.call("Shared Topic", workspace: @workspace, type: "unknown").length
  end

  test "clamps limit to valid bounds and respects default limit" do
    35.times do |i|
      Document.create!(workspace: @workspace, title: "Batch Document #{i}", source: "# Source\n\nCommonKeyword")
    end

    default_results = WorkSearch.call("CommonKeyword", workspace: @workspace)
    assert_equal WorkSearch::DEFAULT_LIMIT, default_results.length

    max_results = WorkSearch.call("CommonKeyword", workspace: @workspace, limit: 100)
    assert_equal WorkSearch::MAX_LIMIT, max_results.length

    min_results = WorkSearch.call("CommonKeyword", workspace: @workspace, limit: 0)
    assert_equal 1, min_results.length
  end

  test "isolates search results to the requested workspace" do
    doc1 = Document.create!(workspace: @workspace, title: "Private Secret", source: "# Secret")
    doc2 = Document.create!(workspace: @other_workspace, title: "Private Secret", source: "# Secret")

    results1 = WorkSearch.call("Private Secret", workspace: @workspace)
    assert_equal [doc1.id], results1.map { |r| r[:id] }

    results2 = WorkSearch.call("Private Secret", workspace: @other_workspace)
    assert_equal [doc2.id], results2.map { |r| r[:id] }
  end

  test "formats context with leading and trailing ellipses when match is surrounded by text" do
    long_prefix = "The quick brown fox jumps over the lazy dog. " * 3
    long_suffix = " More trailing details follow at the end of the text." * 3
    doc = Document.create!(workspace: @workspace, title: "Padded", source: "# Doc\n\n#{long_prefix}UniqueAnchor#{long_suffix}")

    results = WorkSearch.call("UniqueAnchor", workspace: @workspace)
    assert_equal 1, results.length
    context = results.first[:context]
    assert context.start_with?("…")
    assert context.end_with?("…")
    assert_includes context, "UniqueAnchor"
  end
end
