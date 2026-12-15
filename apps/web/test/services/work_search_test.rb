require "test_helper"

class WorkSearchTest < ActiveSupport::TestCase
  setup do
    @workspace = Workspace.default
    @other_workspace = Workspace.create!(name: "Other", slug: "other-workspace-#{SecureRandom.hex(4)}")
  end

  def replace_postgresql_overflow_chunks(work, source:, mask:, headings: "")
    return unless ActiveRecord::Base.connection.adapter_name == "PostgreSQL"

    replace_postgresql_short_gram_field(work, "search_content", source) if (mask.to_i & 8).positive?
    replace_postgresql_short_gram_field(work, "search_headings", headings) if (mask.to_i & 4).positive?
    WorkSearchOverflowChunk.replace_for_work!(
      work_id: work.id,
      lock_version: work.reload.lock_version,
      overflow_mask: mask,
      source: source,
      headings: headings
    )
  end

  def replace_postgresql_short_gram_field(work, field, full_value)
    return unless ActiveRecord::Base.connection.adapter_name == "PostgreSQL"

    work.reload
    WorkSearchShortGram.where(work_id: work.id, field: field).delete_all
    overflow_mask = WorkSearchShortGrams.insert_for_work!(
      work_id: work.id,
      workspace_id: work.workspace_id,
      fields: { field => work[field].to_s },
      full_overflow_fields: { field => full_value.to_s }
    )
    bit = 1 << WorkSearchShortGrams::FIELDS.fetch(field)
    current_mask = work.search_short_gram_overflow_mask.to_i
    Work.where(id: work.id).update_all(
      search_short_gram_overflow_mask: (current_mask & ~bit) | (overflow_mask & bit)
    )
  end

  def replace_postgresql_alias_short_grams(work)
    raw_aliases = JSON.parse(work.reload.search_aliases_raw.presence || "[]")
    full_aliases = ([work.search_title_display] + Array(raw_aliases)).join(" ")
    replace_postgresql_short_gram_field(work, "search_aliases", full_aliases)
  end

  test "returns empty array for blank or whitespace query" do
    assert_empty WorkSearch.call("", workspace: @workspace)
    assert_empty WorkSearch.call("   ", workspace: @workspace)
    assert_empty WorkSearch.call(nil, workspace: @workspace)
    assert_empty WorkSearch.call('""', workspace: @workspace)
  end

  test "bounds query length and clause count before building the ranked SQL" do
    Document.create!(workspace: @workspace, title: "Many terms", source: "# Source")

    assert_empty WorkSearch.call("x" * (WorkSearch::MAX_QUERY_CHARS + 1), workspace: @workspace)
    assert_empty WorkSearch.call((1..(WorkSearch::MAX_QUERY_CLAUSES + 1)).map { |i| "term#{i}" }.join(" "), workspace: @workspace)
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

  test "indexes visible Markdown while preserving comment examples inside code" do
    doc = Document.create!(
      workspace: @workspace,
      title: "VisibleTitle <!-- HiddenTitleToken -->",
      source: "# VisibleHeading\n\n<!--\n# HiddenHeadingToken\nConfidentialBodyToken\n-->\n\n```markdown\n<!-- CodeExampleToken -->\n```"
    )

    assert_empty WorkSearch.call("HiddenTitleToken", workspace: @workspace)
    assert_empty WorkSearch.call("HiddenHeadingToken", workspace: @workspace)
    assert_empty WorkSearch.call("ConfidentialBodyToken", workspace: @workspace)
    visible = WorkSearch.call("VisibleTitle", workspace: @workspace).find { |result| result[:id] == doc.id }
    assert_equal "VisibleTitle", visible[:title]

    code = WorkSearch.call("CodeExampleToken", workspace: @workspace).find { |result| result[:id] == doc.id }
    assert_equal "content", code[:matched_in]
  end

  test "indexes projected alias text and does not expose comment-only titles" do
    doc = Document.create!(workspace: @workspace, title: "<!-- Hidden title -->", source: "SharedResultNeedle")
    doc.document_aliases.create!(workspace: @workspace, alias_name: "VisibleAlias <!-- HiddenAliasToken -->")

    assert_empty WorkSearch.call("HiddenAliasToken", workspace: @workspace)
    alias_result = WorkSearch.call("VisibleAlias", workspace: @workspace).find { |result| result[:id] == doc.id }
    assert_equal "alias", alias_result[:matched_in]

    title_result = WorkSearch.call("SharedResultNeedle", workspace: @workspace).find { |result| result[:id] == doc.id }
    assert_equal "Untitled document", title_result[:title]

    doc.update!(source: "Updated source")
    assert_empty WorkSearch.call("Hidden title", workspace: @workspace)
    refute_includes doc.reload.search_aliases, "hidden title"
  end

  test "reassigning a database alias refreshes both former and current Works" do
    former = Document.create!(workspace: @workspace, title: "Former owner", source: "# Former owner")
    current = Document.create!(workspace: @workspace, title: "Current owner", source: "# Current owner")
    alias_record = DocumentAlias.create!(workspace: @workspace, work: former, alias_name: "MovableAliasNeedle")

    assert_equal [former.id], WorkSearch.call("MovableAliasNeedle", workspace: @workspace).map { |result| result[:id] }

    alias_record.update!(work: current)

    assert_equal [current.id], WorkSearch.call("MovableAliasNeedle", workspace: @workspace).map { |result| result[:id] }
  end

  test "overflow aliases exclude hidden title comments from matches and excerpts" do
    document = Document.create!(
      workspace: @workspace,
      title: "Visible title <!-- HiddenTitleNeedle -->",
      source: "# Initial"
    )
    document.update!(source: "# Updated")

    stub_const(WorkSearchText, :MAX_NORMALIZED_SEARCH_BYTES, 16) do
      DocumentAlias.create!(
        workspace: @workspace,
        work: document,
        alias_name: "A" * 40 + " OverflowAliasNeedle"
      )

      assert_empty WorkSearch.call("HiddenTitleNeedle", workspace: @workspace)
      result = WorkSearch.call("OverflowAliasNeedle", workspace: @workspace).sole
      assert_equal "alias", result[:matched_in]
      refute_includes result[:context], "HiddenTitleNeedle"
    end
  end

  test "content excerpts never return source-only Markdown comments" do
    doc = Document.create!(
      workspace: @workspace,
      title: "Excerpt redaction",
      source: "Visible before <!-- hidden excerpt secret --> VisibleNeedle after"
    )

    result = WorkSearch.call("VisibleNeedle", workspace: @workspace).find { |entry| entry[:id] == doc.id }

    assert result
    refute_includes result[:context], "hidden excerpt secret"
  end

  test "drops a ranked hit if the Work changes before result assembly" do
    doc = Document.create!(workspace: @workspace, title: "Search race", source: "StaleContentNeedle")
    original_lock_version = doc.reload.lock_version
    connection = Work.connection
    original_select_all = connection.method(:select_all)
    changed_after_rank = false
    intercept_ranked_query = lambda do |sql, *arguments, **keywords|
      rows = original_select_all.call(sql, *arguments, **keywords)
      query_text = sql.respond_to?(:to_sql) ? sql.to_sql : sql.to_s
      if !changed_after_rank && query_text.include?("search_ranked")
        changed_after_rank = true
        Work.where(id: doc.id).update_all(
          source: "Fresh content",
          search_content: WorkSearchText.normalize("Fresh content"),
          search_source_bytes: "Fresh content".bytesize,
          search_offsets: "[]",
          lock_version: original_lock_version + 1
        )
      end
      rows
    end

    connection.define_singleton_method(:select_all, &intercept_ranked_query)
    begin
      results =
      WorkSearch.call("StaleContentNeedle", workspace: @workspace)
    ensure
      connection.singleton_class.remove_method(:select_all) if connection.singleton_class.instance_methods(false).include?(:select_all)
    end

    assert changed_after_rank
    assert_empty results
  end

  test "drops a hit if the source changes while its excerpt is assembled" do
    doc = Document.create!(workspace: @workspace, title: "Excerpt race", source: "ExcerptRaceNeedle")
    original_lock_version = doc.reload.lock_version
    connection = Work.connection
    original_select_all = connection.method(:select_all)
    changed_after_offsets = false
    intercept_offsets_query = lambda do |sql, *arguments, **keywords|
      rows = original_select_all.call(sql, *arguments, **keywords)
      query_text = sql.respond_to?(:to_sql) ? sql.to_sql : sql.to_s
      if !changed_after_offsets && query_text.include?("search_offsets")
        changed_after_offsets = true
        fresh_source = "Fresh source"
        Work.where(id: doc.id).update_all(
          source: fresh_source,
          search_content: WorkSearchText.normalize(fresh_source),
          search_source_bytes: fresh_source.bytesize,
          search_offsets: "[]",
          lock_version: original_lock_version + 1
        )
      end
      rows
    end

    connection.define_singleton_method(:select_all, &intercept_offsets_query)
    begin
      results = WorkSearch.call("ExcerptRaceNeedle", workspace: @workspace)
    ensure
      connection.singleton_class.remove_method(:select_all) if connection.singleton_class.instance_methods(false).include?(:select_all)
    end

    assert changed_after_offsets
    assert_empty results
  end

  test "drops a hit if an alias changes without changing the Work lock version" do
    doc = Document.create!(workspace: @workspace, title: "Alias race", source: "# Alias race")
    alias_record = doc.document_aliases.create!(workspace: @workspace, alias_name: "Racing alias")
    doc.refresh_search_aliases!
    original_lock_version = doc.reload.lock_version
    connection = Work.connection
    original_select_all = connection.method(:select_all)
    changed_after_rank = false
    intercept_ranked_query = lambda do |sql, *arguments, **keywords|
      rows = original_select_all.call(sql, *arguments, **keywords)
      query_text = sql.respond_to?(:to_sql) ? sql.to_sql : sql.to_s
      if !changed_after_rank && query_text.include?("search_ranked")
        changed_after_rank = true
        DocumentAlias.where(id: alias_record.id).delete_all
        Work.find(doc.id).refresh_search_aliases!
      end
      rows
    end

    connection.define_singleton_method(:select_all, &intercept_ranked_query)
    begin
      results = WorkSearch.call("Racing alias", workspace: @workspace)
    ensure
      connection.singleton_class.remove_method(:select_all) if connection.singleton_class.instance_methods(false).include?(:select_all)
    end

    assert changed_after_rank
    assert_equal original_lock_version, doc.reload.lock_version
    assert_empty results
  end

  test "short substring clauses match interiors and suffixes with HD-07 ranking" do
    content = Document.create!(workspace: @workspace, title: "General notes", source: "pain and encyclopedia")
    title = Document.create!(workspace: @workspace, title: "AI guide", source: "Overview")

    ai_results = WorkSearch.call("ai", workspace: @workspace)
    assert_equal [title.id, content.id], ai_results.map { |result| result[:id] }
    assert_equal [120, 40], ai_results.map { |result| result[:score] }
    assert_equal "content", ai_results.second[:matched_in]
    assert_equal [content.id], WorkSearch.call("ia", workspace: @workspace).map { |result| result[:id] }
    assert_equal [content.id], WorkSearch.call("ai pedia", workspace: @workspace).map { |result| result[:id] }
  end

  test "short substring clauses treat SQL wildcard characters literally" do
    percent = Document.create!(workspace: @workspace, title: "Percent marker", source: "100% covered")
    underscore = Document.create!(workspace: @workspace, title: "Underscore marker", source: "under_score")
    slash = Document.create!(workspace: @workspace, title: "Slash marker", source: "back\\slash")

    assert_equal [percent.id], WorkSearch.call("%", workspace: @workspace).map { |result| result[:id] }
    assert_equal [underscore.id], WorkSearch.call("_", workspace: @workspace).map { |result| result[:id] }
    assert_equal [slash.id], WorkSearch.call("\\", workspace: @workspace).map { |result| result[:id] }
  end

  test "heading extraction shares JavaScript whitespace semantics" do
    doc = Document.create!(
      workspace: @workspace,
      title: "Whitespace headings",
      source: "\t# TabHeading\n\u00a0## NbspHeading\n    # IndentedContent"
    )

    assert_equal "heading", WorkSearch.call("TabHeading", workspace: @workspace).first[:matched_in]
    assert_equal "heading", WorkSearch.call("NbspHeading", workspace: @workspace).first[:matched_in]
    assert_equal "content", WorkSearch.call("IndentedContent", workspace: @workspace).first[:matched_in]
  end

  test "front matter delimiters retain trimEnd-only heading semantics" do
    source = "---\n# Metadata note\nkey: x\n\u00a0---\n# Real heading\n"

    assert_equal ["# Metadata note", "# Real heading"], WorkSearchText.search_headings(source).split("\n")
    assert_equal ["# Still body"], WorkSearchText.search_headings(" ---\nkey: x\n---\n# Still body\n").split("\n")
  end

  test "heading extraction ignores fenced code in both fence styles" do
    doc = Document.create!(
      workspace: @workspace,
      title: "Fence-aware headings",
      source: "# VisibleHeading\n\n```markdown\n# HiddenBacktickHeading\n```\n\n  ~~~~text\n## HiddenTildeHeading\n  ~~~~\n"
    )

    assert_equal "heading", WorkSearch.call("VisibleHeading", workspace: @workspace).sole[:matched_in]
    assert_equal "content", WorkSearch.call("HiddenBacktickHeading", workspace: @workspace).sole[:matched_in]
    assert_equal "content", WorkSearch.call("HiddenTildeHeading", workspace: @workspace).sole[:matched_in]
  end

  test "oversized source headings after the renderer limit retain heading rank and context" do
    oversized_source = "opening body\n" + ("x" * (Source::JavascriptRenderer::MAX_RENDER_BYTES + 1)) +
      "\n# LateRendererLimitTerm"
    heading_work = Document.create!(
      workspace: @workspace,
      title: "Late heading projection",
      source: "# Initial"
    )
    raw_headings = heading_work.send(
      :search_headings_for_materialization,
      oversized_source,
      false,
      ""
    )
    assert_operator oversized_source.bytesize, :>, Source::JavascriptRenderer::MAX_RENDER_BYTES
    Work.where(id: heading_work.id).update_all(
      search_headings_raw: raw_headings,
      search_headings_bytes: raw_headings.bytesize,
      search_headings: WorkSearchText.normalize(raw_headings),
      search_heading_offsets: WorkSearchText.source_offsets(raw_headings)
    )
    Document.create!(
      workspace: @workspace,
      title: "Content only",
      source: "LateRendererLimitTerm"
    )

    results = WorkSearch.call("LateRendererLimitTerm", workspace: @workspace)

    assert_equal heading_work.id, results.first[:id]
    assert_equal "heading", results.first[:matched_in]
    assert_includes results.first[:context], "LateRendererLimitTerm"
  end

  test "dense oversized heading fallback retains no per-line heading array" do
    renderer = Source::JavascriptRenderer
    original_limit = renderer.const_get(:MAX_RENDER_BYTES)
    renderer.send(:remove_const, :MAX_RENDER_BYTES)
    renderer.const_set(:MAX_RENDER_BYTES, 64)
    source = "# DenseFallbackHeading\n" * 20_000
    document = Document.create!(workspace: @workspace, title: "Fallback heading index", source: source)

    assert_equal 20_000, document.search_headings_raw.lines.count
    result = WorkSearch.call("DenseFallbackHeading", workspace: @workspace).sole
    assert_equal document.id, result[:id]
    assert_equal "heading", result[:matched_in]
  ensure
    renderer.send(:remove_const, :MAX_RENDER_BYTES) if renderer
    renderer.const_set(:MAX_RENDER_BYTES, original_limit) if renderer && original_limit
  end

  test "context centers on the first query clause found in the selected field" do
    gap = "far away " * 24
    doc = Document.create!(
      workspace: @workspace,
      title: "Term Overview",
      source: "# Notes\n\nAlpha #{gap}Beta Gamma"
    )

    result = WorkSearch.call("Alpha Beta Gamma", workspace: @workspace).sole

    assert_equal "content", result[:matched_in]
    assert_includes result[:context], "Alpha"
    refute_includes result[:context], "Beta"
  end

  test "supports quoted phrase search and matches across line breaks" do
    doc = Document.create!(workspace: @workspace, title: "Survey Notes", source: "# Survey\n\nA memorable\nphrase from field research.")

    results = WorkSearch.call('"memorable phrase"', workspace: @workspace)
    assert_equal 1, results.length
    assert_equal doc.id, results.first[:id]
  end

  test "trims whitespace around quoted search clauses like the desktop ranker" do
    doc = Document.create!(workspace: @workspace, title: "Alphabet Notes", source: "# Notes\n\nBody")

    assert_equal [doc.id], WorkSearch.call('" alpha "', workspace: @workspace).map { |result| result[:id] }
  end

  test "quoted phrase candidates must match the contiguous phrase before the result limit" do
    false_positive = Document.create!(
      workspace: @workspace,
      title: "Needle reference",
      source: "# Notes\n\nquoted words in between phrase"
    )
    exact_match = Document.create!(
      workspace: @workspace,
      title: "Exact phrase",
      source: "# Notes\n\nquoted phrase needle"
    )
    false_positive.update_columns(updated_at: exact_match.updated_at + 1.second)
    assert_operator false_positive.updated_at, :>=, exact_match.updated_at

    results = WorkSearch.call('"quoted phrase" needle', workspace: @workspace, limit: 1)

    assert_equal [exact_match.id], results.map { |result| result[:id] }
  end

  test "ignores diacritics and case when matching" do
    doc = Document.create!(workspace: @workspace, title: "Café au Lait Report", source: "# Résumé\n\nNotes from Zürich")

    assert_equal [doc.id], WorkSearch.call("cafe", workspace: @workspace).map { |r| r[:id] }
    assert_equal [doc.id], WorkSearch.call("resume", workspace: @workspace).map { |r| r[:id] }
    assert_equal [doc.id], WorkSearch.call("zurich", workspace: @workspace).map { |r| r[:id] }
    assert_equal [doc.id], WorkSearch.call("CAFÉ", workspace: @workspace).map { |r| r[:id] }
  end

  test "title excerpts preserve the original case and diacritics without exposing comments" do
    doc = Document.create!(
      workspace: @workspace,
      title: "Éléphant <!-- HiddenTitleNeedle --> Report",
      source: "# Notes"
    )

    result = WorkSearch.call("elephant", workspace: @workspace).sole

    assert_equal doc.id, result[:id]
    assert_equal "title", result[:matched_in]
    assert_includes result[:context], "Éléphant"
    assert_includes result[:context], "Report"
    refute_includes result[:context], "HiddenTitleNeedle"
    refute_includes result[:context], "éléphant"
  end

  test "strips decomposed spacing marks with the desktop normalization rules" do
    doc = Document.create!(workspace: @workspace, title: "Indic text", source: "# Indic\n\nकि")

    assert_equal [doc.id], WorkSearch.call("क", workspace: @workspace).map { |result| result[:id] }
    assert_equal [doc.id], WorkSearch.call("कि", workspace: @workspace).map { |result| result[:id] }
  end

  test "heading excerpts preserve source spelling and include long heading matches" do
    doc = Document.create!(
      workspace: @workspace,
      title: "Heading excerpt",
      source: "# #{'é' * 90} Needle RÉSUMÉ\n"
    )

    result = WorkSearch.call("needle", workspace: @workspace).sole

    assert_equal "heading", result[:matched_in]
    assert_includes result[:context], "Needle"
    assert_includes result[:context], "RÉSUMÉ"
    refute_includes result[:context], "resume"
  end

  test "long heading excerpts map sparse offsets through decomposed Unicode and whitespace" do
    raw_prefix = ("Cafe\u0301\u00a0" * 2_500)
    doc = Document.create!(
      workspace: @workspace,
      title: "Long heading offsets",
      source: "# #{raw_prefix}Needle Ω\n"
    )

    result = WorkSearch.call("needle", workspace: @workspace).sole

    assert_equal "heading", result[:matched_in]
    assert_includes result[:context], "Needle Ω"
    assert_includes result[:context], "Cafe\u0301"
    refute_includes result[:context], "cafe"
    assert_operator doc.search_heading_offsets.bytesize, :>, 2
  end

  test "indexed content excerpts retain matches beyond long collapsed whitespace runs" do
    doc = Document.create!(
      workspace: @workspace,
      title: "Whitespace excerpt",
      source: "needle#{' ' * 20_000}tail"
    )

    result = WorkSearch.call("tail", workspace: @workspace).sole

    assert_equal doc.id, result[:id]
    assert_equal "content", result[:matched_in]
    assert_includes result[:context], "tail"
  end

  test "lowercases Greek final sigma with the same contextual rule as desktop" do
    doc = Document.create!(workspace: @workspace, title: "Greek source", source: "ΟΣ")

    assert_equal "ος", WorkSearchText.normalize("ΟΣ")
    assert_equal "οσ:α", WorkSearchText.normalize("ΟΣ:Α")
    assert_equal [doc.id], WorkSearch.call("ος", workspace: @workspace).map { |result| result[:id] }
    assert_empty WorkSearch.call("οσ", workspace: @workspace)
  end

  test "overflow matching preserves order around Unicode case-ignorable characters" do
    source = "AΣ'B"
    scanner = WorkSearchText::OverflowSearchScanner.new(["aσ'b", "a'σb"])
    source.b.bytes.each_slice(2) { |bytes| scanner.feed_bytes(bytes.pack("C*")) }
    offsets = scanner.finish

    assert_equal "aσ'b", WorkSearchText.normalize(source)
    assert offsets.key?("aσ'b")
    refute offsets.key?("a'σb")
    assert_equal "οσ:α", WorkSearchText.normalize("ΟΣ:Α")
  end

  test "overflow scanning skips projected comments and matches across their removed range" do
    source = "Visible<!-- private overflow needle -->Tail"
    comment_start = source.index("<!--")
    comment_end = source.index("-->") + 3
    removed_ranges = [{ from: comment_start, to: comment_end }]
    scanner = WorkSearchText::OverflowSearchScanner.new(
      ["private overflow needle", "visibletail"],
      removed_ranges: removed_ranges
    )
    source.b.bytes.each_slice(5) { |bytes| scanner.feed_bytes(bytes.pack("C*")) }
    offsets = scanner.finish

    refute offsets.key?("private overflow needle")
    assert offsets.key?("visibletail")
    search = WorkSearch.new("visibletail", workspace: @workspace, limit: 12, type: nil)
    excerpt = search.send(:remove_source_ranges_from_excerpt, source, 0, [[comment_start, comment_end]])
    assert_equal "VisibleTail", excerpt
  end

  test "overflow scanning accepts persisted comment range pairs" do
    source = "Visible<!-- private overflow needle -->Tail"
    comment_start = source.index("<!--")
    comment_end = source.index("-->") + 3
    scanner = WorkSearchText::OverflowSearchScanner.new(
      ["private overflow needle", "visibletail"],
      removed_ranges: [[comment_start, comment_end]]
    )
    source.b.bytes.each_slice(5) { |bytes| scanner.feed_bytes(bytes.pack("C*")) }
    offsets = scanner.finish

    refute offsets.key?("private overflow needle")
    assert offsets.key?("visibletail")
  end

  test "SQLite and PostgreSQL overflow fallbacks ignore comments in authoritative source" do
    source = "Visible<!-- private needle -->Tail"
    doc = Document.create!(workspace: @workspace, title: "Projected overflow", source: source)
    comment_start = source.index("<!--")
    comment_end = source.index("-->") + 3
    search = WorkSearch.new("private", workspace: @workspace, limit: 12, type: nil)
    removed_ranges = [{ from: comment_start, to: comment_end }]

    private_offsets = search.send(
      :find_normalized_offsets_for_work_column,
      doc.id,
      "source",
      ["private"],
      expected_lock_version: doc.lock_version,
      removed_ranges: removed_ranges
    )
    visible_offsets = search.send(
      :find_normalized_offsets_for_work_column,
      doc.id,
      "source",
      ["visibletail"],
      expected_lock_version: doc.lock_version,
      removed_ranges: removed_ranges
    )

    assert_empty private_offsets
    assert visible_offsets.key?("visibletail")
  end

  test "escapes backslash and SQL LIKE metacharacters as literal search text" do
    doc = Document.create!(
      workspace: @workspace,
      title: "Literal characters",
      source: "# Literal\n\npath\\segment 100% _value"
    )

    ["path\\segment", "100%", "_value"].each do |query|
      assert_equal [doc.id], WorkSearch.call(query, workspace: @workspace).map { |result| result[:id] }
    end
  end

  test "normalizes UTF-8 bytes imported with a binary encoding" do
    assert_equal "resume", WorkSearchText.normalize("Résumé".b)
  end

  test "compatibility normalization bounds intermediate chunks and preserves sigma across boundaries" do
    source = "ﷺ" * 30_000
    maximum_chunk_bytes = 0
    WorkSearchText.each_nfkd_chunk(source) do |chunk|
      maximum_chunk_bytes = [maximum_chunk_bytes, chunk.bytesize].max
    end

    normalized_character = WorkSearchText.normalize("ﷺ")
    normalized_source = WorkSearchText.normalize(source)

    assert_operator maximum_chunk_bytes, :<=, WorkSearchText::NORMALIZATION_CHUNK_BYTES * 12
    assert_equal normalized_character * source.length, normalized_source
    boundary_sigma = "A" * WorkSearchText::NORMALIZATION_CHUNK_BYTES + "Σ\u0301"
    assert WorkSearchText.normalize(boundary_sigma).end_with?("ς")
  end

  test "bounded Unicode normalization never exceeds its byte budget at a chunk boundary" do
    limit = WorkSearchText::NORMALIZATION_CHUNK_BYTES
    source = ("x" * (limit - 1)) + "e\u0301 c"

    normalized, overflow = WorkSearchText.normalize_with_limit(source, byte_limit: limit)

    assert overflow
    assert_operator normalized.bytesize, :<=, limit
  end

  test "PostgreSQL overflow chunk boundaries preserve complete UTF-8 characters" do
    source = ("x" * (WorkSearchOverflowChunk::CHUNK_BYTES - 1)) + "😀tail"

    chunks = WorkSearchOverflowChunk.each_utf8_chunk(source).to_a

    assert_equal source, chunks.map { |_index, _start, chunk, _last| chunk }.join
    assert chunks.all? { |_index, _start, chunk, _last| chunk.valid_encoding? }
    assert_operator chunks.map { |_index, _start, chunk, _last| chunk.bytesize }.max, :<=, WorkSearchOverflowChunk::CHUNK_BYTES
    assert_equal [0, 1], chunks.map(&:first)
    assert_equal [false, true], chunks.map(&:last)
  end

  test "overflow content stays searchable after the normalized field cap with mixed clauses" do
    document = Document.create!(workspace: @workspace, title: "Mixed library topic", source: "# Placeholder")
    source = ("ﷺ" * 2_100_000) + "\nOverflowNeedleTail" + ("\u2003" * 700) + "Tail"
    normalized, overflow = WorkSearchText.normalize_with_limit(source)

    assert overflow
    assert_operator normalized.bytesize, :<=, WorkSearchText::MAX_NORMALIZED_SEARCH_BYTES
    Work.where(id: document.id).update_all(
      source: source,
      search_content: normalized,
      search_source_bytes: source.bytesize,
      search_overflow_mask: 8,
      search_offsets: "[]"
    )
    replace_postgresql_overflow_chunks(document, source: source, mask: 8)

    content_result = WorkSearch.call("OverflowNeedleTail", workspace: @workspace).sole
    mixed_result = WorkSearch.call("OverflowNeedleTail Mixed", workspace: @workspace).sole

    assert_equal "content", content_result[:matched_in]
    assert_includes content_result[:context], "OverflowNeedleTail"
    assert_equal "…OverflowNeedleTail Tail", content_result[:context]
    assert_equal 160, mixed_result[:score]
    assert_equal document.id, mixed_result[:id]
  end

  test "PostgreSQL overflow chunks preserve comment projection source offsets on save" do
    skip unless ActiveRecord::Base.connection.adapter_name == "PostgreSQL"

    document = nil
    stub_const(WorkSearchText, :MAX_NORMALIZED_SEARCH_BYTES, 2) do
      document = Document.create!(
        workspace: @workspace,
        title: "Overflow projection",
        source: "ab<!-- removed private text -->cd"
      )
    end
    replace_postgresql_short_gram_field(document, "search_content", "abcd")

    assert_operator document.reload.search_overflow_mask.to_i & 8, :>, 0
    result = WorkSearch.call("abcd", workspace: @workspace).sole
    assert_equal document.id, result[:id]
    assert_equal "content", result[:matched_in]
    assert_includes result[:context].downcase, "abcd"
    assert_not_includes result[:context], "private"
  end

  test "SQLite overflow search streams bounded source blobs into the scanner" do
    skip unless ActiveRecord::Base.connection.adapter_name == "SQLite"

    test_chunk_bytes = 64 * 1024
    source = ("x" * (test_chunk_bytes - 1)) +
      "😀" + ("x" * (test_chunk_bytes * 2)) + "LateNeedle"
    document = Document.create!(workspace: @workspace, title: "SQLite source chunks", source: "# Initial")
    Work.where(id: document.id).update_all(
      source: source,
      search_content: "",
      search_source_bytes: source.bytesize,
      search_overflow_mask: 8
    )
    search = WorkSearch.new("LateNeedle", workspace: @workspace, limit: 12, type: nil)
    chunk_sql = search.send(
      :sqlite_search_source_chunks_sql,
      document.id,
      "source",
      document.reload.lock_version,
      chunk_bytes: test_chunk_bytes
    )
    query_plan = ActiveRecord::Base.connection
      .select_rows("EXPLAIN QUERY PLAN #{chunk_sql}")
      .map(&:last)
      .join("\n")
    offsets = search.send(
      :find_normalized_offsets_for_work_column,
      document.id,
      "source",
      ["lateneedle"],
      expected_lock_version: document.reload.lock_version
    )
    chunk_sizes = []
    search.send(
      :each_sqlite_search_source_chunk,
      document.id,
      "source",
      document.lock_version,
      chunk_bytes: test_chunk_bytes
    ) { |chunk| chunk_sizes << chunk.bytesize }
    early_scanner = WorkSearchText::OverflowSearchScanner.new(["x"])
    chunks_read = search.send(
      :feed_sqlite_search_source_to_scanner,
      early_scanner,
      document.id,
      "source",
      document.lock_version,
      chunk_bytes: test_chunk_bytes
    )

    assert_equal source.b.index("LateNeedle".b), offsets.fetch("lateneedle").first
    assert_equal 1, chunks_read
    assert_equal 0, early_scanner.finish.fetch("x").first
    assert_match(/substr\(CAST\(value AS BLOB\)/i, chunk_sql)
    refute_match(/ORDER BY/i, chunk_sql)
    refute_match(/MATERIALIZE source_value/i, query_plan)
    assert_match(/CO-ROUTINE chunks/i, query_plan)
    assert_match(/SEARCH works USING INTEGER PRIMARY KEY/i, query_plan)
    refute_match(/TEMP B-TREE/i, query_plan)
    assert_equal source.bytesize, chunk_sizes.sum
    assert_operator chunk_sizes.length, :>, 1
    assert_operator chunk_sizes.max, :<=, test_chunk_bytes
    assert_equal [document.id], WorkSearch.call("LateNeedle", workspace: @workspace).map { |result| result[:id] }
  end

  test "PostgreSQL overflow COPY query emits version-checked bounded source rows" do
    search = WorkSearch.new("needle", workspace: @workspace, limit: 12, type: nil)
    sql = search.send(:postgresql_search_source_copy_sql, 123, "source", 7)

    assert_match(/COPY \(/i, sql)
    assert_match(/FROM "?work_search_overflow_chunks"?/i, sql)
    assert_match(/lock_version\s*=\s*7/i, sql)
    assert_match(/field\s*=\s*'content'/i, sql)
    assert_match(/int4send\(chunk_index\)/i, sql)
    assert_match(/is_last/i, sql)
    assert_match(/ORDER BY chunk_index/i, sql)
    refute_match(/substring\(|char_length\(|FROM works/i, sql)
  end

  test "PostgreSQL overflow fallback converts once and slices bounded bytea rows" do
    search = WorkSearch.new("needle", workspace: @workspace, limit: 12, type: nil)
    sql = search.send(:postgresql_search_source_fallback_copy_sql, 123, "source", 7)

    assert_match(/convert_to\("?source"?, 'UTF8'\)/i, sql)
    assert_match(/WITH RECURSIVE/i, sql)
    assert_match(/substring\(source_value\.value FROM/i, sql)
    refute_match(/char_length\(/i, sql)
    assert_equal 1, sql.scan(/convert_to\(/i).length
  end

  test "PostgreSQL overflow COPY stops early and restores the connection after scanner errors" do
    skip unless ActiveRecord::Base.connection.adapter_name == "PostgreSQL"

    source = "EarlyNeedle" + ("x" * (16 * 1024 * 1024))
    document = Document.create!(workspace: @workspace, title: "PostgreSQL source cursor", source: "# Initial")
    Work.where(id: document.id).update_all(
      source: source,
      search_content: "",
      search_source_bytes: source.bytesize,
      search_overflow_mask: 8
    )
    replace_postgresql_overflow_chunks(document, source: source, mask: 8)
    search = WorkSearch.new("EarlyNeedle", workspace: @workspace, limit: 12, type: nil)
    expected_lock_version = document.reload.lock_version
    scanner = WorkSearchText::OverflowSearchScanner.new(["earlyneedle"])

    bytes_scanned = search.send(
      :feed_postgresql_search_source_to_scanner,
      scanner,
      document.id,
      "source",
      expected_lock_version
    )

    assert_operator bytes_scanned, :<, source.bytesize / 2
    assert_equal 0, scanner.finish.fetch("earlyneedle").first
    raw_connection = Work.connection.raw_connection
    assert_equal 1, raw_connection.exec("SELECT 1").getvalue(0, 0).to_i

    raising_scanner = WorkSearchText::OverflowSearchScanner.new(["never"])
    raising_scanner.define_singleton_method(:feed_bytes) { |_chunk| raise "scanner failure" }
    assert_raises(RuntimeError) do
      search.send(
        :feed_postgresql_search_source_to_scanner,
        raising_scanner,
        document.id,
        "source",
        expected_lock_version
      )
    end
    assert_equal 1, raw_connection.exec("SELECT 1").getvalue(0, 0).to_i
  end

  test "PostgreSQL overflow search falls back when cached chunks are missing" do
    skip unless ActiveRecord::Base.connection.adapter_name == "PostgreSQL"

    source = ("x" * WorkSearchOverflowChunk::CHUNK_BYTES) + "FallbackNeedle"
    document = Document.create!(workspace: @workspace, title: "Missing overflow chunks", source: "# Initial")
    Work.where(id: document.id).update_all(
      source: source,
      search_content: "",
      search_source_bytes: source.bytesize,
      search_overflow_mask: 8
    )
    replace_postgresql_short_gram_field(document, "search_content", source)
    WorkSearchOverflowChunk.insert_all!([{
      work_id: document.id,
      lock_version: document.reload.lock_version,
      field: "content",
      chunk_index: 1,
      start_byte: WorkSearchOverflowChunk::CHUNK_BYTES,
      chunk_text: "FallbackNeedle",
      is_last: true
    }])

    result = WorkSearch.call("FallbackNeedle", workspace: @workspace).sole

    assert_equal document.id, result[:id]
    assert_equal "content", result[:matched_in]
    assert_includes result[:context], "FallbackNeedle"
  end

  test "PostgreSQL Work saves replace and carry forward overflow chunk generations" do
    skip unless ActiveRecord::Base.connection.adapter_name == "PostgreSQL"

    document = nil
    source = "a large overflow body that exceeds its test-only normalization limit"
    stub_const(WorkSearchText, :MAX_NORMALIZED_SEARCH_BYTES, 16) do
      document = Document.create!(workspace: @workspace, title: "Overflow generation", source: "small")
      document.update!(source: source)

      rows = WorkSearchOverflowChunk.where(work_id: document.id, field: "content").order(:chunk_index)
      assert_equal source, rows.pluck(:chunk_text).join
      assert rows.where(lock_version: document.lock_version).exists?

      document.update!(title: "Overflow generation renamed")
      rows = WorkSearchOverflowChunk.where(work_id: document.id, field: "content")
      assert_equal [document.lock_version], rows.distinct.pluck(:lock_version)
      assert_equal source, rows.order(:chunk_index).pluck(:chunk_text).join

      document.update!(source: "short")
      assert_empty WorkSearchOverflowChunk.where(work_id: document.id)
    end
  end

  test "metadata saves never promote stale overflow chunks after an out-of-band source update" do
    skip unless ActiveRecord::Base.connection.adapter_name == "PostgreSQL"

    old_source = "OldNeedle"
    current_source = "CurrentNeedle"
    document = Document.create!(workspace: @workspace, title: "Stale chunk generation", source: "# Initial")
    Work.where(id: document.id).update_all(
      source: old_source,
      search_content: "",
      search_source_bytes: old_source.bytesize,
      search_overflow_mask: 8
    )
    replace_postgresql_overflow_chunks(document, source: old_source, mask: 8)
    old_lock_version = document.reload.lock_version
    Work.where(id: document.id).update_all(
      source: current_source,
      search_source_bytes: current_source.bytesize,
      lock_version: old_lock_version + 1
    )
    replace_postgresql_short_gram_field(document, "search_content", current_source)

    document.reload.update!(title: "Stale chunk generation renamed")

    assert WorkSearchOverflowChunk.where(work_id: document.id, lock_version: old_lock_version).exists?
    refute WorkSearchOverflowChunk.where(work_id: document.id, lock_version: document.lock_version).exists?
    assert_empty WorkSearch.call("OldNeedle", workspace: @workspace)
    assert_equal document.id, WorkSearch.call("CurrentNeedle", workspace: @workspace).sole[:id]
  end

  test "overflow excerpts anchor their bounded read at the match after collapsed whitespace" do
    document = Document.create!(workspace: @workspace, title: "Overflow whitespace", source: "# Initial")
    source = "needle#{' ' * 20_000}tail"
    Work.where(id: document.id).update_all(
      source: source,
      search_content: "",
      search_source_bytes: source.bytesize,
      search_overflow_mask: 8
    )
    replace_postgresql_overflow_chunks(document, source: source, mask: 8)

    result = WorkSearch.call("tail", workspace: @workspace).sole

    assert_equal "content", result[:matched_in]
    assert_includes result[:context], "tail"
  end

  test "overflow excerpts preserve a full source phrase across a multi-megabyte whitespace gap" do
    document = Document.create!(workspace: @workspace, title: "Large phrase context", source: "# Initial")
    source = "LEFT" + (" " * (2 * 1024 * 1024 + 64)) + "RIGHT"
    Work.where(id: document.id).update_all(
      source: source,
      search_content: "",
      search_source_bytes: source.bytesize,
      search_source_removed_ranges: "[]",
      search_comment_projection_complete: true,
      search_overflow_mask: 8
    )
    replace_postgresql_overflow_chunks(document, source: source, mask: 8)

    result = WorkSearch.call('"LEFT RIGHT"', workspace: @workspace).sole

    assert_equal "content", result[:matched_in]
    assert_equal "LEFT RIGHT", result[:context]
  end

  test "overflow excerpts keep the earliest clause match when later clauses span another window" do
    document = Document.create!(workspace: @workspace, title: "First match context", source: "# Initial")
    source = "firstneedle" + ("x" * 1_100_000) + "firstneedle" + ("y" * 100_000) + "secondneedle"
    Work.where(id: document.id).update_all(
      source: source,
      search_content: "",
      search_source_bytes: source.bytesize,
      search_overflow_mask: 8
    )
    replace_postgresql_overflow_chunks(document, source: source, mask: 8)

    result = WorkSearch.call("firstneedle secondneedle", workspace: @workspace).sole

    assert_equal "content", result[:matched_in]
    assert_includes result[:context], "firstneedle"
    refute result[:context].start_with?("…"), "the first match is at the beginning of the source"
  end

  test "overflow matching preserves final sigma across a long combining-mark run" do
    document = Document.create!(workspace: @workspace, title: "Sigma boundary", source: "# Initial")
    source = "AΣ" + ("\u0301" * 65_536) + "B"
    query = WorkSearchText.normalize("AΣ")
    Work.where(id: document.id).update_all(
      source: source,
      search_content: "",
      search_source_bytes: source.bytesize,
      search_overflow_mask: 8
    )
    replace_postgresql_overflow_chunks(document, source: source, mask: 8)

    assert_equal "aσb", WorkSearchText.normalize(source)
    assert_equal "aς", query
    refute WorkSearch.call(query, workspace: @workspace).any? { |result| result[:id] == document.id }
    streamed_hit = WorkSearchText.find_normalized_offsets_for_clauses(source, ["aσb"]).fetch("aσb")
    assert_equal 0, streamed_hit.first
    assert_equal 0, streamed_hit.at(2)
  end

  test "overflow scanner keeps sigma lookahead memory bounded for chunked case-ignorable runs" do
    scanner = WorkSearchText::OverflowSearchScanner.new(["σ"])
    scanner.feed_bytes("AΣ".b)
    chunk = "'" * (64 * 1024)
    ring_slots = "σ".length + 70 + 1

    2.times do
      scanner.feed_bytes(chunk)
      states = scanner.instance_variable_get(:@scan_states)

      assert_equal 2, states.length
      assert_equal ring_slots, scanner.instance_variable_get(:@ring).length
      refute states.any? { |state| state.members.include?(:ring) }
    end

    scanner.feed_bytes("B".b)
    offsets = scanner.finish

    assert_equal 1, offsets.fetch("σ").first
    refute scanner.instance_variable_defined?(:@pending_sigma_ignorables)
  end

  test "repeated contextual sigma shares one query-sized offset ring" do
    sigma_pairs = 2_000
    query = ("aσ" * sigma_pairs) + "b"
    scanner = WorkSearchText::OverflowSearchScanner.new([query])
    source = "AΣ" * sigma_pairs

    scanner.feed_bytes(source.b)
    states = scanner.instance_variable_get(:@scan_states)

    assert_equal 2, states.length
    assert_same states[0].offsets, states[1].offsets
    assert_equal query.length + 71, scanner.instance_variable_get(:@ring).length
    refute states.any? { |state| state.members.include?(:ring) }

    scanner.feed_bytes("B".b)
    offsets = scanner.finish

    assert_equal 0, offsets.fetch(query).first
  end

  test "streamed overflow offsets preserve byte and character positions through UTF-8 input" do
    source = "😀" + ("x" * 100) + "Needle" + ("y" * 100)
    offsets = WorkSearchText.find_normalized_offsets_for_clauses(source, ["needle"]).fetch("needle")
    match_character = source.index("Needle")
    context_character = [match_character - 70, 0].max

    assert_equal source[0...match_character].bytesize, offsets.first
    assert_equal match_character, offsets.at(2)
    assert_equal source[0...context_character].bytesize, offsets.second
    assert_equal context_character, offsets.at(3)
  end

  test "overflow scanner preserves pending whitespace before case-ignorable punctuation" do
    source = "AΣ\uFEFF'B"
    normalized = WorkSearchText.normalize(source)
    offsets = WorkSearchText.find_normalized_offsets_for_clauses(source, [normalized]).fetch(normalized)

    assert_equal "aσ 'b", normalized
    assert_equal 0, offsets.first
    assert_equal source.bytesize, offsets.at(4)
  end

  test "alias refresh records overflow and searches the authoritative alias text" do
    document = Document.create!(workspace: @workspace, title: "Alias overflow", source: "# Alias overflow")
    alias_text = ("ﷺ" * 80) + "AliasNeedleTail"
    original_limit = WorkSearchText::MAX_NORMALIZED_SEARCH_BYTES
    WorkSearchText.send(:remove_const, :MAX_NORMALIZED_SEARCH_BYTES)
    WorkSearchText.const_set(:MAX_NORMALIZED_SEARCH_BYTES, 128)

    DocumentAlias.create!(workspace: @workspace, work: document, alias_name: alias_text)

    assert_operator document.reload.search_overflow_mask.to_i & 2, :>, 0
    result = WorkSearch.call("AliasNeedleTail", workspace: @workspace).sole
    assert_equal "alias", result[:matched_in]
    assert_includes result[:context], "AliasNeedleTail"
  ensure
    WorkSearchText.send(:remove_const, :MAX_NORMALIZED_SEARCH_BYTES) if WorkSearchText.const_defined?(:MAX_NORMALIZED_SEARCH_BYTES, false)
    WorkSearchText.const_set(:MAX_NORMALIZED_SEARCH_BYTES, original_limit) if original_limit
  end

  test "overflow alias matching includes the title prefix before aliases" do
    document = Document.create!(workspace: @workspace, title: "CrossPrefix", source: "# CrossPrefix")
    alias_text = "AliasPrefix " + ("ﷺ" * 80)
    original_limit = WorkSearchText::MAX_NORMALIZED_SEARCH_BYTES
    WorkSearchText.send(:remove_const, :MAX_NORMALIZED_SEARCH_BYTES)
    WorkSearchText.const_set(:MAX_NORMALIZED_SEARCH_BYTES, 128)

    DocumentAlias.create!(workspace: @workspace, work: document, alias_name: alias_text)

    assert_operator document.reload.search_overflow_mask.to_i & 2, :>, 0
    result = WorkSearch.call('"CrossPrefix AliasPrefix"', workspace: @workspace).sole
    assert_equal document.id, result[:id]
    assert_equal "alias", result[:matched_in]
    assert_includes result[:context], "CrossPrefix AliasPrefix"
  ensure
    WorkSearchText.send(:remove_const, :MAX_NORMALIZED_SEARCH_BYTES) if WorkSearchText.const_defined?(:MAX_NORMALIZED_SEARCH_BYTES, false)
    WorkSearchText.const_set(:MAX_NORMALIZED_SEARCH_BYTES, original_limit) if original_limit
  end

  test "overflow fallback does not load source when only aliases overflow" do
    document = Document.create!(workspace: @workspace, title: "Alias only overflow", source: "# Initial")
    Work.where(id: document.id).update_all(
      source: "x" * 200_000,
      search_aliases: "",
      search_aliases_raw: '["AliasNeedle"]',
      search_overflow_mask: 2
    )
    replace_postgresql_alias_short_grams(document)
    statements = []
    subscriber = ->(_name, _start, _finish, _id, payload) { statements << payload[:sql] if payload[:sql].to_s.match?(/SELECT/i) }

    result = nil
    ActiveSupport::Notifications.subscribed(subscriber, "sql.active_record") do
      result = WorkSearch.call("AliasNeedle", workspace: @workspace).sole
    end

    assert_equal document.id, result[:id]
    assert_equal "alias", result[:matched_in]
    refute_match(/SELECT\s+works\.source\s+FROM/i, statements.join("\n"))
  end

  test "overflow rows use bounded excerpts for an indexed content hit" do
    document = Document.create!(
      workspace: @workspace,
      title: "Indexed content with alias overflow",
      source: ("😀" * 100) + "NeedleTail"
    )
    Work.where(id: document.id).update_all(
      search_aliases: "",
      search_aliases_raw: '["AliasOverflow"]',
      search_overflow_mask: 2
    )
    replace_postgresql_alias_short_grams(document)
    statements = []
    subscriber = ->(_name, _start, _finish, _id, payload) { statements << payload[:sql] if payload[:sql].to_s.match?(/SELECT/i) }

    result = nil
    ActiveSupport::Notifications.subscribed(subscriber, "sql.active_record") do
      result = WorkSearch.call("NeedleTail", workspace: @workspace).sole
    end

    assert_equal document.id, result[:id]
    assert_equal "content", result[:matched_in]
    assert_includes result[:context], "NeedleTail"
    assert_match(/substr\(works\.source,/i, statements.join("\n"))
    refute_match(/SELECT\s+works\.source\s+FROM/i, statements.join("\n"))
  end

  test "short gram overflow fields stay exact candidates" do
    skip unless ActiveRecord::Base.connection.adapter_name == "PostgreSQL"

    document = Document.create!(workspace: @workspace, title: "Short gram overflow", source: "# Initial\n\nqz")
    WorkSearchShortGram.where(work_id: document.id).delete_all
    Work.where(id: document.id).update_all(search_short_gram_overflow_mask: 8)

    result = WorkSearch.call("qz", workspace: @workspace).sole

    assert_equal document.id, result[:id]
    assert_equal "content", result[:matched_in]
  end

  test "short gram candidates include the complete normalized overflow field" do
    source = "abcdefghij café ΟΣ tailneedle"
    indexed_grams = nil
    overflow_mask = nil

    stub_const(WorkSearchText, :NORMALIZATION_CHUNK_BYTES, 4) do
      overflow_mask = WorkSearchShortGrams.each_field(
        { "search_content" => "indexed prefix" },
        full_overflow_fields: { "search_content" => source }
      ) do |_field, grams, overflow|
        indexed_grams = grams
        assert_not overflow
      end
    end

    assert_equal 0, overflow_mask
    ["ef", "cafe", "ος", "tailneedle"].each do |query|
      normalized_query = WorkSearchText.normalize(query)
      assert WorkSearchShortGrams.candidate_grams(normalized_query).all? { |gram| indexed_grams.include?(gram) },
        "expected normalized grams for #{query.inspect} in the full overflow field"
    end
  end

  test "short gram postings carry normalized adjacency across stripped combining marks" do
    source = "a" + ("\u0301" * 12) + "b"
    indexed_grams = nil

    stub_const(WorkSearchText, :NORMALIZATION_CHUNK_BYTES, 4) do
      WorkSearchShortGrams.each_field(
        { "search_content" => "" },
        full_overflow_fields: { "search_content" => source }
      ) do |_field, grams, overflow|
        indexed_grams = grams
        assert_not overflow
      end
    end

    assert_equal "ab", WorkSearchText.normalize(source)
    required_grams = WorkSearchShortGrams.candidate_grams("ab")
    assert required_grams.all? { |gram| indexed_grams.include?(gram) }
  end

  test "overflow search narrows to full-field gram candidates and refreshes changed tails" do
    skip unless ActiveRecord::Base.connection.adapter_name == "PostgreSQL"

    source_prefix = "a" * 96
    document = nil
    stub_const(WorkSearchText, :MAX_NORMALIZED_SEARCH_BYTES, 16) do
      decoy = Document.create!(workspace: @workspace, title: "Unrelated repeated field", source: "#{source_prefix}\nAn unrelated section with no query terms")
      document = Document.create!(workspace: @workspace, title: "Large repeated field", source: "#{source_prefix}\nInitial tail")
      original_indexed_content = document.search_content
      document.update!(source: "#{source_prefix}\nZebraQuasar appears after the indexed prefix")
      assert_equal original_indexed_content, document.reload.search_content

      service = WorkSearch.new("ZebraQuasar", workspace: @workspace, limit: 12, type: nil)
      scope = Work.where(workspace_id: @workspace.id).where.not(search_overflow_mask: 0)
      candidates = service.send(:constrain_overflow_clause_candidates, scope, "zebraquasar").pluck(:id)
      assert_equal [document.id], candidates
      refute_includes candidates, decoy.id

      result = service.call.sole
      assert_equal document.id, result[:id]
      assert_equal "content", result[:matched_in]
      assert_includes result[:context], "ZebraQuasar"
    end
  end

  test "source saves refresh full overflow alias grams when the normalized prefix is unchanged" do
    skip unless ActiveRecord::Base.connection.adapter_name == "PostgreSQL"

    alias_source = ->(tail) { "---\nelef_aliases: [\"#{'a' * 96} #{tail}\"]\n---\n# Portable alias" }
    stub_const(WorkSearchText, :MAX_NORMALIZED_SEARCH_BYTES, 16) do
      document = Document.create!(workspace: @workspace, title: "Portable alias", source: alias_source.call("InitialAlias"))
      normalized_prefix = document.search_aliases

      document.update!(source: alias_source.call("ZebraQuasar"))
      document.reload

      assert_equal normalized_prefix, document.search_aliases
      assert_equal 2, document.search_overflow_mask.to_i & 2
      alias_grams = WorkSearchShortGram.where(work_id: document.id, field: "search_aliases").pluck(:gram)
      required_grams = WorkSearchShortGrams.candidate_grams(WorkSearchText.normalize("ZebraQuasar"))
      assert_equal required_grams.sort, (required_grams & alias_grams).sort

      result = WorkSearch.call("ZebraQuasar", workspace: @workspace).sole
      assert_equal document.id, result[:id]
      assert_equal "alias", result[:matched_in]
    end
  end

  test "PostgreSQL short clause candidates use the short gram index" do
    skip unless ActiveRecord::Base.connection.adapter_name == "PostgreSQL"

    now = Time.current
    rows = Array.new(3_000) do |index|
      {
        title: "Short gram plan #{index}",
        source: "",
        kind: "document",
        workspace_id: @workspace.id,
        created_at: now,
        updated_at: now
      }
    end
    Work.authorize_derived_metadata_writer!
    ids = Work.insert_all!(rows, returning: ["id"]).rows.flatten
    postings = ids.map do |id|
      { work_id: id, workspace_id: @workspace.id, field: "search_content", gram: "xy" }
    end
    postings << { work_id: ids.first, workspace_id: @workspace.id, field: "search_content", gram: "qz" }
    WorkSearchShortGram.insert_all!(postings)
    ActiveRecord::Base.connection.execute("ANALYZE work_search_short_grams")
    ActiveRecord::Base.connection.execute("ANALYZE works")

    search = WorkSearch.new("qz", workspace: @workspace, limit: 12, type: nil)
    scope = search.send(:constrain_short_clause_candidates, Work.where(workspace_id: @workspace.id), "qz")
    plan = scope.explain.inspect

    assert_match(/index_work_search_short_grams_lookup/, plan)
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
    assert_equal [120, 100, 75, 40], results.map { |result| result[:score] }
    assert_operator results[0][:score], :>, results[1][:score]
    assert_operator results[1][:score], :>, results[2][:score]
    assert_operator results[2][:score], :>, results[3][:score]
  end

  test "mixed title and alias matches center context on the winning alias field" do
    doc = Document.create!(workspace: @workspace, title: "Alpha overview", source: "# Source")
    doc.document_aliases.create!(workspace: @workspace, alias_name: "Needle one")
    doc.document_aliases.create!(workspace: @workspace, alias_name: "Needle two")

    result = WorkSearch.call("Alpha Needle one Needle two", workspace: @workspace).sole

    assert_equal "alias", result[:matched_in]
    assert_includes result[:context], "Needle one"
  end

  test "portable Markdown aliases are ranked and shown in alias context" do
    doc = Document.create!(
      workspace: @workspace,
      title: "Current title",
      source: "---\nelef_aliases: [\"Portable older title\"]\n---\n# Other heading"
    )

    result = WorkSearch.call("portable older", workspace: @workspace).sole

    assert_equal doc.id, result[:id]
    assert_equal "alias", result[:matched_in]
    assert_includes result[:context], "Portable older title"
  end

  test "uses Unicode lowercase title keys and bytewise ties across database collations" do
    upper = Document.create!(workspace: @workspace, title: "Ä SearchTie", source: "# Upper")
    lower = Document.create!(workspace: @workspace, title: "ä SearchTie", source: "# Lower")
    shared_time = Time.utc(2025, 1, 1)
    upper.update_columns(updated_at: shared_time)
    lower.update_columns(updated_at: shared_time)

    results = WorkSearch.call("SearchTie", workspace: @workspace)

    assert_equal [lower.id, upper.id], results.map { |result| result[:id] }
  end

  test "orders Greek final sigma title ties like the desktop ranker" do
    final_sigma = Document.create!(workspace: @workspace, title: "ΟΣ SearchTie", source: "# Final sigma")
    medial_sigma = Document.create!(workspace: @workspace, title: "Οσ SearchTie", source: "# Medial sigma")
    shared_time = Time.utc(2025, 1, 1)
    final_sigma.update_columns(updated_at: shared_time)
    medial_sigma.update_columns(updated_at: shared_time)

    assert_equal "ος searchtie", final_sigma.reload.search_sort_title
    assert_equal "οσ searchtie", medial_sigma.reload.search_sort_title
    assert_equal [final_sigma.id, medial_sigma.id], WorkSearch.call("SearchTie", workspace: @workspace).map { |result| result[:id] }
  end

  test "orders equal-score overflow candidates with all deterministic tie breakers" do
    service = WorkSearch.allocate
    service.instance_variable_set(:@limit, 3)
    candidates = [
      { score: 40, _sort_updated_at: 10, _sort_title: "charlie", id: 4 },
      { score: 40, _sort_updated_at: 10, _sort_title: "bravo", id: 2 },
      { score: 40, _sort_updated_at: 10, _sort_title: "bravo", id: 3 },
      { score: 40, _sort_updated_at: 11, _sort_title: "alpha", id: 1 }
    ]
    retained = []
    candidates.each { |candidate| service.send(:retain_top_result!, retained, candidate) }

    assert_equal [[11, "alpha", 1], [10, "bravo", 3], [10, "bravo", 2]],
      retained.map { |result| [result[:_sort_updated_at], result[:_sort_title], result[:id]] }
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

  test "maps excerpts through compatibility expansions and exact 180 character endings" do
    expanded = Document.create!(workspace: @workspace, title: "Expanded source", source: ("ﬃ" * 100) + " Needle")
    exact = Document.create!(workspace: @workspace, title: "Exact source", source: "z" * 180)

    expanded_context = WorkSearch.call("needle", workspace: @workspace).find { |result| result[:id] == expanded.id }.fetch(:context)
    exact_context = WorkSearch.call("z", workspace: @workspace).find { |result| result[:id] == exact.id }.fetch(:context)

    assert_includes expanded_context, "Needle"
    assert_equal "z" * 180, exact_context
    refute exact_context.end_with?("…")
  end

  test "content excerpts read a bounded source slice instead of each matching document" do
    padding = "far words " * 4_000
    doc = Document.create!(workspace: @workspace, title: "Large source context", source: "#{padding}UniqueSourceMarker")
    statements = []
    subscriber = ->(_name, _start, _finish, _id, payload) { statements << payload[:sql] if payload[:sql].to_s.match?(/SELECT/i) }

    result = nil
    ActiveSupport::Notifications.subscribed(subscriber, "sql.active_record") do
      result = WorkSearch.call("UniqueSourceMarker", workspace: @workspace).sole
    end

    assert_equal doc.id, result[:id]
    assert_equal "content", result[:matched_in]
    assert_includes result[:context], "UniqueSourceMarker"
    context_sql = statements.find { |sql| sql.match?(/substr\(works\.source,/i) }
    assert context_sql, "expected the selected content excerpt to use SQL substr"
    assert_match(/substr\(works\.source,\s*\d+,\s*#{WorkSearchText::SOURCE_OFFSET_STRIDE + 181}\)/i, context_sql)
    refute_match(/SELECT\s+works\.source\s+FROM/i, statements.join("\n"))
  end

  test "source offset checkpoints preserve pending collapsed whitespace" do
    source = ("x" * (WorkSearchText::SOURCE_OFFSET_STRIDE - 2)) + " \t" + ("y" * 200) + " Needle"
    doc = Document.create!(workspace: @workspace, title: "Offset boundary", source: source)

    checkpoint = JSON.parse(doc.search_offsets).find { |entry| entry.first == WorkSearchText::SOURCE_OFFSET_STRIDE }
    assert_equal [WorkSearchText::SOURCE_OFFSET_STRIDE, WorkSearchText::SOURCE_OFFSET_STRIDE - 2, true], checkpoint
    result = WorkSearch.call("Needle", workspace: @workspace).find { |hit| hit[:id] == doc.id }
    assert_includes result.fetch(:context), "Needle"
  end

  test "comment projection checkpoints map to original source after a large removed range" do
    projected = "beforeNeedle"
    offsets = WorkSearchText.source_offsets_with_removed_ranges(
      projected,
      [{ from: 6, to: 20_006 }]
    )

    assert_equal [[0, 0, false], [20_006, 6, false]], JSON.parse(offsets)
  end

  test "excerpt whitespace follows ECMAScript whitespace without treating NEL as a separator" do
    bom = Document.create!(workspace: @workspace, title: "BOM context", source: "alpha\uFEFFbeta")
    nel = Document.create!(workspace: @workspace, title: "NEL context", source: "alpha\u0085beta")

    bom_context = WorkSearch.call("alpha", workspace: @workspace).find { |result| result[:id] == bom.id }.fetch(:context)
    nel_context = WorkSearch.call("alpha", workspace: @workspace).find { |result| result[:id] == nel.id }.fetch(:context)

    assert_equal "alpha beta", bom_context
    assert_includes nel_context, "\u0085"
  end
end
