require "test_helper"
require "stringio"

class PersistenceServicesTest < ActiveSupport::TestCase
  test "stale saves preserve the submitted content as a recovery revision" do
    work = Presentation.create!(title: "Concurrent", source: "# Initial")
    first = Drafts::Save.call(
      work,
      source: "# Server version",
      lock_version: work.lock_version,
      base_revision: work.revision_token,
      edit_session_id: "server-tab"
    )

    assert first.success?
    base_only_stale = Drafts::Save.call(
      work.reload,
      source: "# Base-only local version",
      base_revision: work.latest_checkpoint.id,
      edit_session_id: "base-only-tab"
    )

    assert base_only_stale.conflict?
    assert_equal "# Server version", work.reload.source

    stale = Drafts::Save.call(
      work.reload,
      source: "# Local version",
      lock_version: 0,
      base_revision: "0:stale",
      edit_session_id: "local-tab"
    )

    assert stale.conflict?
    assert_equal "# Server version", work.reload.source
    assert_equal "# Local version", stale.recovery_revision.source
    assert_equal "recovery", stale.recovery_revision.status
    assert_no_difference("WorkRevision.where(status: 'recovery').count") do
      repeated = Drafts::Save.call(
        work.reload,
        source: "# Local version",
        lock_version: 0,
        base_revision: "0:stale",
        edit_session_id: "local-tab"
      )
      assert repeated.conflict?
    end
  end

  test "checkpoints are grouped and restore creates a new immutable revision" do
    work = Document.create!(title: "History", source: "# Initial")
    initial = work.latest_checkpoint
    initial.update_columns(updated_at: 31.seconds.ago)

    saved = Drafts::Save.call(
      work,
      source: "# Checkpoint",
      lock_version: work.lock_version,
      base_revision: work.revision_token,
      edit_session_id: "typing-session"
    )

    assert saved.success?
    checkpoint = saved.checkpoint
    assert_equal "checkpoint", checkpoint.status
    assert_equal "typing-session", checkpoint.edit_session_id

    restored = DraftRestorer.call(work.reload, initial)

    assert_equal initial.source, work.reload.source
    assert_not_equal initial.id, restored.revision.id
    assert_equal "restore", restored.revision.reason
    assert_equal "restore", restored.revision.status
    assert_raises(ActiveRecord::ReadOnlyRecord) { restored.revision.update!(source: "# Mutated") }
  end

  test "publishing pins a release while later drafts become stale" do
    presentation = Presentation.create!(title: "Pinned", source: "# First")
    published = PresentationReleasePublisher.call(presentation)
    release = published.release

    Drafts::Save.call(
      presentation.reload,
      source: "# Later draft",
      lock_version: presentation.lock_version,
      base_revision: presentation.revision_token,
      checkpoint: true
    )

    assert release.reload.stale?
    assert_equal "# First", release.presentation.source
    assert_equal "stale", presentation.reload.published_release_status

    republished = PresentationReleasePublisher.call(presentation.reload)
    assert_equal "# Later draft", republished.release.presentation.source
    assert_equal republished.release.id, presentation.reload.published_release.id
    assert_equal republished.release.id, PresentationReleasePublisher.call(presentation.reload).release.id
  end

  test "published releases pin presentation metadata and detect asset changes" do
    presentation = Presentation.create!(title: "Pinned title", source: "# Published")
    release = PresentationReleasePublisher.call(presentation).release

    presentation.update!(title: "Renamed after publish")

    assert_equal "Pinned title", release.presentation.title
    assert_predicate release.reload, :stale?

    presentation.assets.attach(io: StringIO.new("asset bytes"), filename: "diagram.txt", content_type: "text/plain")

    assert_predicate release.reload, :stale?

    republished = PresentationReleasePublisher.call(presentation.reload).release
    assert_equal "Renamed after publish", republished.presentation.title
    assert_equal PresentationRelease.asset_manifest_for(presentation), republished.asset_manifest
    assert_not_predicate republished.reload, :stale?
  end

  test "destroying a published work removes its pinned release safely" do
    presentation = Presentation.create!(title: "Disposable release", source: "# Published")
    release = PresentationReleasePublisher.call(presentation).release

    presentation.destroy!

    assert_not Presentation.exists?(presentation.id)
    assert_not PresentationRelease.exists?(release.id)
  end

  test "forks retain origin provenance and remain independent after parent deletion" do
    parent = Presentation.create!(title: "Parent", source: "# Origin")
    child = parent.fork_as("inspiration")
    child.save!
    edge = child.lineage_edge

    assert_equal parent.latest_checkpoint.id, edge.origin_revision_id
    assert_equal "# Origin", child.fork_source

    parent.update!(source: "# Later parent draft")
    assert_equal "# Origin", child.reload.fork_source

    parent.destroy!

    assert_nil child.reload.parent
    assert_equal "# Origin", child.fork_source
    assert_equal "Parent", child.fork_parent_title
    assert_equal "# Origin", child.source
  end

  test "work packages round-trip stable identity, release provenance, and assets" do
    source = "# Published\n\nOriginal content"
    presentation = Presentation.create!(title: "Package", source: source)
    presentation.assets.attach(io: StringIO.new("asset bytes"), filename: "diagram.txt", content_type: "text/plain")
    media_bytes = "round-trip image bytes"
    presentation.reload.assets.attach(io: StringIO.new(media_bytes), filename: "visual.png", content_type: "image/png")
    media_digest = Digest::SHA256.hexdigest(media_bytes)
    presentation.assets.blobs.last.update!(metadata: presentation.assets.blobs.last.metadata.merge("elef_sha256" => media_digest))
    source_with_media = "#{source}\n\n![Visual](elef-asset:#{media_digest} \"fit:cover\")"
    presentation.reload.update!(source: source_with_media)
    PresentationReleasePublisher.call(presentation)
    Drafts::Save.call(
      presentation.reload,
      source: "# Current draft\n\n![Visual](elef-asset:#{media_digest} \"fit:cover\")",
      lock_version: presentation.lock_version,
      base_revision: presentation.revision_token,
      checkpoint: true
    )
    target_workspace = Workspace.create!(name: "Package import", slug: "package-import-#{SecureRandom.hex(6)}")

    package = WorkPackage::Exporter.call(presentation.reload, include_revisions: true)
    Zip::File.open_buffer(package) do |zip|
      assert zip.find_entry("presentation.md")
      assert_includes zip.read("presentation.md"), "assets/visual.png"
      assert zip.find_entry("assets/visual.png")
    end
    imported = WorkPackage::Importer.call(StringIO.new(package), workspace: target_workspace)

    assert_equal "# Current draft\n\n![Visual](elef-asset:#{media_digest} \"fit:cover\")", imported.source
    assert_equal source_with_media, imported.published_release.presentation.source
    assert_equal presentation.published_release.source_digest, imported.published_release.source_digest
    assert_equal %w[diagram.txt visual.png], imported.assets.map { |asset| asset.filename.to_s }
    assert_equal "application/octet-stream", imported.assets.first.content_type
    assert_includes imported.assets.blobs.map { |blob| WorkAssets.digest(blob) }, media_digest
    assert_includes imported.published_release.presentation.assets.blobs.map { |blob| WorkAssets.digest(blob) }, media_digest
    assert_equal presentation.presentation_detail.settings, imported.presentation_detail.settings
    assert_equal PresentationRelease.asset_manifest_for(imported), imported.published_release.asset_manifest
  end

  test "work package manifest content types cannot restore active HTML or SVG media" do
    presentation = Presentation.create!(title: "Untrusted media manifest", source: "# Media")
    presentation.assets.attach(io: StringIO.new("<svg><script>alert(1)</script></svg>"), filename: "diagram.svg", content_type: "image/svg+xml")
    presentation.assets.attach(io: StringIO.new("<script>alert(1)</script>"), filename: "notes.html", content_type: "text/html")
    package = WorkPackage::Exporter.call(presentation)
    unsafe_package = rewrite_package_manifest(package) do |manifest|
      manifest.fetch("assets").each do |asset|
        asset["content_type"] = "image/png"
      end
    end
    workspace = Workspace.create!(name: "Unsafe package", slug: "unsafe-package-#{SecureRandom.hex(6)}")

    imported = WorkPackage::Importer.call(StringIO.new(unsafe_package), workspace: workspace)

    assert_equal 2, imported.assets.blobs.count
    assert_equal ["application/octet-stream"], imported.assets.blobs.map(&:content_type).uniq
  end

  test "work package importer rejects repeated asset declarations before attaching" do
    presentation = Presentation.create!(title: "Repeated asset declaration", source: "# Media")
    presentation.assets.attach(io: StringIO.new("image bytes"), filename: "image.png", content_type: "image/png")
    package = WorkPackage::Exporter.call(presentation)
    workspace = Workspace.create!(name: "Repeated assets", slug: "repeated-assets-#{SecureRandom.hex(6)}")

    duplicate_package = rewrite_package_manifest(package) do |manifest|
      manifest["assets"] << manifest.fetch("assets").first.dup
    end
    error = assert_raises(ArgumentError) do
      WorkPackage::Importer.call(StringIO.new(duplicate_package), workspace: workspace)
    end
    assert_match(/duplicate asset path/, error.message)
    assert_empty workspace.works

    oversized_package = rewrite_package_manifest(package) do |manifest|
      asset = manifest.fetch("assets").first
      manifest["assets"] = Array.new(WorkPackage::Importer::MAX_ARCHIVE_ENTRIES + 1) { asset.dup }
    end
    error = assert_raises(ArgumentError) do
      WorkPackage::Importer.call(StringIO.new(oversized_package), workspace: workspace)
    end
    assert_match(/assets exceeds the 10,000 item limit/, error.message)
    assert_empty workspace.works
  end

  test "work package importer bounds revision and document alias declarations" do
    document = Document.create!(title: "Bounded declarations", source: "# Notes")
    package = WorkPackage::Exporter.call(document, include_revisions: true)
    workspace = Workspace.create!(name: "Bounded declarations", slug: "bounded-declarations-#{SecureRandom.hex(6)}")

    oversized_revisions = rewrite_package_manifest(package) do |manifest|
      manifest["revisions"] = Array.new(WorkPackage::Importer::MAX_ARCHIVE_ENTRIES + 1) do |index|
        { "id" => "revision-#{index}" }
      end
    end
    error = assert_raises(ArgumentError) do
      WorkPackage::Importer.call(StringIO.new(oversized_revisions), workspace: workspace)
    end
    assert_match(/revisions exceeds the 10,000 item limit/, error.message)
    assert_empty workspace.works

    oversized_aliases = rewrite_package_json_entry(package, "metadata.json") do |metadata|
      metadata.fetch("document")["aliases"] = Array.new(WorkPackage::Importer::MAX_ARCHIVE_ENTRIES + 1) do |index|
        "alias-#{index}"
      end
    end
    error = assert_raises(ArgumentError) do
      WorkPackage::Importer.call(StringIO.new(oversized_aliases), workspace: workspace)
    end
    assert_match(/document aliases exceeds the 10,000 item limit/, error.message)
    assert_empty workspace.works
  end

  test "work package importer bounds compressed input and archive expansion" do
    oversized_input = Object.new
    maximum_archive_size = WorkPackage::Importer::MAX_ARCHIVE_FILE_BYTES
    oversized_input.define_singleton_method(:size) { maximum_archive_size + 1 }
    oversized_input.define_singleton_method(:pos) { 0 }
    oversized_input.define_singleton_method(:rewind) {}
    oversized_input.define_singleton_method(:seek) { |_position| }
    oversized_input.define_singleton_method(:read) { |_length| raise "oversized input should be rejected before reading" }

    error = assert_raises(ArgumentError) { WorkPackage::Importer.call(oversized_input) }
    assert_match(/600 MB compressed archive limit/, error.message)

    manifest_size = WorkPackage::Importer::MAX_MANIFEST_JSON_BYTES + 1
    oversized_manifest_zip = zip_with_entries([
      ["manifest.json", SecureRandom.random_bytes(manifest_size)],
      ["metadata.json", "{}"],
      ["source.md", "# Work"]
    ])
    error = assert_raises(ArgumentError) { WorkPackage::Importer.call(StringIO.new(oversized_manifest_zip)) }
    assert_match(/manifest\.json exceeds the 4 MB JSON limit/, error.message)

    metadata_size = WorkPackage::Importer::MAX_METADATA_JSON_BYTES + 1
    oversized_metadata_zip = zip_with_entries([
      ["manifest.json", JSON.generate("work" => { "kind" => "presentation", "title" => "Work" })],
      ["metadata.json", SecureRandom.random_bytes(metadata_size)],
      ["source.md", "# Work"]
    ])
    error = assert_raises(ArgumentError) { WorkPackage::Importer.call(StringIO.new(oversized_metadata_zip)) }
    assert_match(/metadata\.json exceeds the 4 MB JSON limit/, error.message)

    json_items = (0..WorkPackage::Importer::MAX_JSON_TOKENS).to_a.join(",")
    high_token_manifest = "{\"work\":{\"kind\":\"presentation\",\"title\":\"Bounded\"},\"assets\":[#{json_items}]}"
    assert_operator high_token_manifest.bytesize, :<=, WorkPackage::Importer::MAX_MANIFEST_JSON_BYTES
    many_json_values_zip = zip_with_entries([
      ["manifest.json", high_token_manifest],
      ["metadata.json", "{}"],
      ["source.md", "# Work"]
    ])
    error = assert_raises(ArgumentError) { WorkPackage::Importer.call(StringIO.new(many_json_values_zip)) }
    assert_match(/500,000 JSON structure item limit/, error.message)

    one_entry_zip = zip_with_entries([["entry.txt", "content"]])
    entry_count_zip = zip_with_declared_entry_count(one_entry_zip, WorkPackage::Importer::MAX_ARCHIVE_ENTRIES + 1)
    zip64_entry_count = zip64_with_entry_count(
      one_entry_zip,
      WorkPackage::Importer::MAX_ARCHIVE_ENTRIES + 1
    )
    [entry_count_zip, zip64_entry_count].each do |archive|
      error = assert_raises(ArgumentError) { WorkPackage::Importer.call(StringIO.new(archive)) }
      assert_match(/10,000 entry limit/, error.message)
    end

    compressed_ratio_zip = zip_with_entries([["payload.bin", "0" * (4 * 1024 * 1024)]])
    error = assert_raises(ArgumentError) { WorkPackage::Importer.call(StringIO.new(compressed_ratio_zip)) }
    assert_match(/compression ratio/, error.message)

    long_name_zip = zip_with_entries([["a" * (WorkPackage::Importer::MAX_ARCHIVE_ENTRY_NAME_BYTES + 1), ""]])
    error = assert_raises(ArgumentError) { WorkPackage::Importer.call(StringIO.new(long_name_zip)) }
    assert_match(/entry name exceeds the 4 KB limit/, error.message)

    entry_size_zip = zip_with_declared_entry_sizes([["payload.bin", ""]], declared_size: WorkPackage::Importer::MAX_ARCHIVE_ENTRY_BYTES + 1)
    error = assert_raises(ArgumentError) { WorkPackage::Importer.call(StringIO.new(entry_size_zip)) }
    assert_match(/50 MB limit/, error.message)

    total_size_zip = zip_with_declared_entry_sizes(
      11.times.map { |index| ["entry-#{index}.bin", ""] },
      declared_size: WorkPackage::Importer::MAX_ARCHIVE_ENTRY_BYTES
    )
    error = assert_raises(ArgumentError) { WorkPackage::Importer.call(StringIO.new(total_size_zip)) }
    assert_match(/500 MB uncompressed archive limit/, error.message)
  end

  test "imported forks do not attach to a parent in another workspace by numeric id" do
    parent = Presentation.create!(title: "Package parent", source: "# Origin")
    child = parent.fork_as("inspiration")
    child.save!
    target_workspace = Workspace.create!(name: "Fork import", slug: "fork-import-#{SecureRandom.hex(6)}")

    package = WorkPackage::Exporter.call(child)
    imported = WorkPackage::Importer.call(StringIO.new(package), workspace: target_workspace)

    assert_nil imported.reload.parent
    assert_equal parent.title, imported.fork_parent_title
    assert_equal parent.source, imported.fork_source
  end

  test "document packages preserve stable identity and aliases" do
    document = Document.create!(title: "Original title", source: "# Notes")
    document.update!(title: "Renamed title")
    document_key = document.document_key
    package = WorkPackage::Exporter.call(document, include_revisions: true)
    target_workspace = Workspace.create!(name: "Document import", slug: "document-import-#{SecureRandom.hex(6)}")
    document.destroy!

    imported = WorkPackage::Importer.call(StringIO.new(package), workspace: target_workspace)

    assert_equal document_key, imported.document_key
    assert_equal ["Original title", "Renamed title"], imported.aliases.map(&:alias_name)
    assert_equal({ document_key: document_key, aliases: ["Original title", "Renamed title"] },
      Source::Document.portable_document_link_metadata(imported.source))
    assert_equal imported, Document.resolve_link("Original title", workspace: target_workspace)
  end

  test "package alias replacement refreshes derived search metadata once for a large alias set" do
    document = Document.create!(workspace: Workspace.default, title: "Imported aliases", source: "# Notes")
    alias_names = Array.new(80) { |index| "Former title #{index}" }
    importer = WorkPackage::Importer.new(StringIO.new, workspace: document.workspace)
    refreshes = 0
    original_refresh = document.method(:refresh_search_aliases!)
    document.define_singleton_method(:refresh_search_aliases!) { refreshes += 1 }
    begin
      importer.send(:import_aliases, document, { "document" => { "aliases" => alias_names } })
    ensure
      document.define_singleton_method(:refresh_search_aliases!, original_refresh)
    end

    assert_equal 1, refreshes
    assert_equal alias_names, document.document_aliases.order(:created_at, :id).pluck(:alias_name)
  end

  test "render cache keys change with source, renderer, settings, and assets" do
    base = Presentations::RenderCache.key(source: "# One", settings: { "theme" => "light" }, asset_manifest: [])

    refute_equal base, Presentations::RenderCache.key(source: "# Two", settings: { "theme" => "light" }, asset_manifest: [])
    refute_equal base, Presentations::RenderCache.key(source: "# One", renderer_version: "next", settings: { "theme" => "light" }, asset_manifest: [])
    refute_equal base, Presentations::RenderCache.key(source: "# One", settings: { "theme" => "dark" }, asset_manifest: [])
    refute_equal base, Presentations::RenderCache.key(source: "# One", settings: { "theme" => "light" }, asset_manifest: [{ "checksum" => "abc" }])
  end

  test "render cache fetch stores and reuses the generated artifact" do
    source = "# Cached rendering #{SecureRandom.hex(8)}"
    calls = 0
    original_cache = Rails.cache
    Rails.cache = ActiveSupport::Cache::MemoryStore.new

    first = Presentations::RenderCache.fetch(source:) do
      calls += 1
      "<h1>cached</h1>"
    end
    second = Presentations::RenderCache.fetch(source:) do
      calls += 1
      "<h1>unexpected second render</h1>"
    end

    assert_equal "<h1>cached</h1>", first
    assert_equal first, second
    assert_equal 1, calls
  ensure
    Rails.cache = original_cache if original_cache
  end

  private

  def rewrite_package_manifest(package)
    rewrite_package_json_entry(package, "manifest.json") { |manifest| yield manifest }
  end

  def rewrite_package_json_entry(package, entry_name)
    zip = Zip::File.open_buffer(package)
    entries = zip.entries.map { |entry| [entry.name, zip.read(entry.name)] }
    zip.close
    json_entry = entries.find { |name, _| name == entry_name }
    raise "exported work package is missing #{entry_name}" unless json_entry

    value = JSON.parse(json_entry.last)
    yield value
    serialized = JSON.generate(value)
    output = Zip::OutputStream.write_buffer do |zip|
      entries.each do |name, data|
        zip.put_next_entry(name)
        zip.write(name == entry_name ? serialized : data)
      end
    end
    output.string
  end

  def zip_with_entries(entries)
    output = Zip::OutputStream.write_buffer do |zip|
      entries.each do |name, data|
        zip.put_next_entry(name)
        zip.write(data)
      end
    end
    output.string
  end

  def zip_with_declared_entry_sizes(entries, declared_size:)
    zip = zip_with_entries(entries).b.dup
    central_directory_offset = 0
    count = 0
    while (central_header = zip.index("PK\x01\x02".b, central_directory_offset))
      zip[central_header + 20, 4] = [declared_size].pack("V")
      zip[central_header + 24, 4] = [declared_size].pack("V")
      name_length, extra_length, comment_length = zip[central_header + 28, 6].unpack("v3")
      central_directory_offset = central_header + 46 + name_length + extra_length + comment_length
      count += 1
    end
    raise "expected #{entries.length} ZIP central directory entries, found #{count}" unless count == entries.length

    zip
  end

  def zip64_with_entry_count(zip, count)
    zip = zip.b.dup
    eocd_offset = zip.rindex("PK\x05\x06".b)
    raise "archive is missing an end-of-central-directory record" unless eocd_offset

    eocd = zip.byteslice(eocd_offset, 22)
    central_directory_size, central_directory_offset = eocd.byteslice(12, 8).unpack("V2")
    zip64_eocd = "PK\x06\x06".b + [44].pack("Q<") + [45, 45].pack("v2") + [0, 0].pack("V2") +
      [count, count, central_directory_size, central_directory_offset].pack("Q<4")
    locator = "PK\x06\x07".b + [0].pack("V") + [eocd_offset].pack("Q<") + [1].pack("V")
    eocd[8, 4] = [0xffff, 0xffff].pack("v2")
    zip.byteslice(0, eocd_offset) + zip64_eocd + locator + eocd
  end

  def zip_with_declared_entry_count(zip, count)
    zip = zip.b.dup
    eocd_offset = zip.rindex("PK\x05\x06".b)
    raise "archive is missing an end-of-central-directory record" unless eocd_offset

    zip[eocd_offset + 8, 4] = [count, count].pack("v2")
    zip
  end
end
