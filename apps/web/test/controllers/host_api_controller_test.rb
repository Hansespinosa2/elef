require "test_helper"

class HostApiControllerTest < ActionDispatch::IntegrationTest
  PIXEL = Base64.decode64("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+i9MwAAAAASUVORK5CYII=").freeze

  setup do
    Document.delete_all
    Presentation.delete_all
  end

  test "works CRUD round-trips snapshots with revision baselines" do
    post "/api/host/works", params: { workspace_id: "default", title: "API doc", kind: "document", text: "# API doc\n" }, as: :json
    assert_response :created
    created = response.parsed_body
    assert_equal "API doc", created["title"]
    assert_equal "document", created["kind"]
    assert_kind_of String, created["baseline"]["revision"]

    get "/api/host/works", params: { workspace_id: "default" }, as: :json
    assert_response :ok
    assert_includes response.parsed_body.map { |work| work["id"] }, created["id"]

    get "/api/host/works/#{created["id"]}", as: :json
    assert_response :ok
    assert_equal "# API doc\n", response.parsed_body["text"]

    patch "/api/host/works/#{created["id"]}",
      params: { text: "# API doc\n\nEdited.\n", baseline_revision: created["baseline"]["revision"] }, as: :json
    assert_response :ok
    assert_equal "# API doc\n\nEdited.\n", response.parsed_body["text"]

    patch "/api/host/works/#{created["id"]}/rename", params: { title: "Renamed doc" }, as: :json
    assert_response :ok
    assert_equal "Renamed doc", response.parsed_body["title"]

    delete "/api/host/works/#{created["id"]}", as: :json
    assert_response :ok
    assert_equal({}, response.parsed_body["card_notes"])
    assert_nil Document.find_by(id: created["id"])
  end

  test "PostgreSQL create and repeated saves return current revision tokens" do
    skip unless ActiveRecord::Base.connection.adapter_name == "PostgreSQL"

    post "/api/host/works",
      params: { workspace_id: "default", title: "Revision token", kind: "document", text: "# Initial" },
      as: :json
    assert_response :created
    created = response.parsed_body
    work = Work.find(created.fetch("id"))
    assert_equal work.revision_token, created.dig("baseline", "revision")

    patch "/api/host/works/#{work.id}",
      params: { text: "# First update\n\nqz", baseline_revision: created.dig("baseline", "revision") },
      as: :json
    assert_response :ok
    first_update = response.parsed_body
    assert_equal Work.find(work.id).revision_token, first_update.dig("baseline", "revision")

    patch "/api/host/works/#{work.id}",
      params: { text: "# Second update", baseline_revision: first_update.dig("baseline", "revision") },
      as: :json
    assert_response :ok
    assert_equal Work.find(work.id).revision_token, response.parsed_body.dig("baseline", "revision")
  end

  test "create without text seeds workspace theme front matter" do
    post "/api/host/works", params: { workspace_id: "default", title: "Seeded", kind: "document" }, as: :json
    assert_response :created

    get "/api/host/works/#{response.parsed_body["id"]}", as: :json
    assert_response :ok
    assert_equal "---\ntheme: match\n---\n# Seeded\n", response.parsed_body["text"]
  end

  test "library previews return a bounded source prefix and a stable revision" do
    source = "# Large preview\n\n#{"early text " * 7_000}\n\nLateMarker"
    document = Document.create!(title: "Large preview", source: source)

    get "/api/host/works/#{document.id}/preview", as: :json

    assert_response :ok
    assert_operator response.parsed_body.fetch("text").length, :<=, HostApiController::MAX_PREVIEW_CHARS
    assert_includes response.parsed_body.fetch("text"), "Large preview"
    refute_includes response.parsed_body.fetch("text"), "LateMarker"

    get "/api/host/works", params: { workspace_id: document.workspace_id }, as: :json
    summary = response.parsed_body.find { |item| item["id"] == document.id.to_s }
    assert_equal document.lock_version.to_s, summary.fetch("preview_version")
  end

  test "rejects unknown work kinds on create and filtered index requests" do
    assert_no_difference("Work.count") do
      post "/api/host/works", params: { title: "Unknown", kind: "unknown" }, as: :json
    end
    assert_response :unprocessable_content
    assert_equal "Choose a valid work kind.", response.parsed_body["error"]

    get "/api/host/works", params: { kind: "unknown" }, as: :json
    assert_response :unprocessable_content
    assert_equal "Choose a valid work kind.", response.parsed_body["error"]
  end

  test "destroy answers recomputed card notes for orphaned forks" do
    parent = Presentation.create!(title: "Note parent", source: "# Parent\n")
    child = parent.fork_as("inspiration")
    child.save!
    assert_equal "Forked from Note parent · inspiration", child.reload.library_card_note

    delete "/api/host/works/#{parent.id}", as: :json
    assert_response :ok
    assert_equal(
      { child.id.to_s => "Parent no longer available · inspiration" },
      response.parsed_body["card_notes"]
    )
  end

  test "stale baselines conflict with the current snapshot" do
    post "/api/host/works", params: { title: "Conflict doc", kind: "document", text: "# v1\n" }, as: :json
    created = response.parsed_body
    stale_revision = created["baseline"]["revision"]

    patch "/api/host/works/#{created["id"]}",
      params: { text: "# v2\n", baseline_revision: stale_revision }, as: :json
    assert_response :ok
    fresh_revision = response.parsed_body["baseline"]["revision"]

    patch "/api/host/works/#{created["id"]}",
      params: { text: "# stale\n", baseline_revision: stale_revision }, as: :json
    assert_response :conflict
    assert_equal "# v2\n", response.parsed_body["current"]["text"]
    assert_equal fresh_revision, response.parsed_body["current"]["baseline"]["revision"]
  end

  test "media lists, resolves, and removes uploads" do
    document = Document.create!(source: "# Media\n")
    digest = nil
    Tempfile.create(["pixel", ".png"]) do |file|
      file.binmode
      file.write(PIXEL)
      file.rewind
      upload = Rack::Test::UploadedFile.new(file.path, "image/png")
      post "/documents/#{document.id}/assets",
        params: { file: upload }, headers: { "Accept" => "application/json" }
    end
    assert_response :created
    digest = response.parsed_body["digest"]
    assert_equal Digest::SHA256.hexdigest(PIXEL), digest

    get "/api/host/works/#{document.id}/media", as: :json
    assert_response :ok
    assert_includes response.parsed_body.map { |item| item["digest"] }, digest

    get "/documents/#{document.id}/assets/#{digest}"
    assert_response :ok
    assert_equal "image/png", response.media_type
    assert_equal PIXEL.b, response.body.b

    delete "/api/host/works/#{document.id}/media/#{digest}", as: :json
    assert_response :ok
    assert_equal({ "removed" => true }, response.parsed_body)

    get "/api/host/works/#{document.id}/media", as: :json
    assert_empty response.parsed_body
  end

  test "settings and search serve the contract shapes" do
    get "/api/host/settings", as: :json
    assert_response :ok
    assert_includes response.parsed_body.keys, "theme"

    patch "/api/host/settings", params: { theme: "light" }, as: :json
    assert_response :ok
    assert_equal "light", response.parsed_body["theme"]

    Document.create!(source: "# Searchable work\n")
    get "/search", params: { q: "Searchable work" }, as: :json
    assert_response :ok
    assert_equal "Searchable work", response.parsed_body["query"]
    assert_includes response.parsed_body["results"].map { |hit| hit["title"] }, "Searchable work"
  end

  test "transfer exports and reimports a work package" do
    document = Document.create!(source: "# Transfer me\n")
    get "/documents/#{document.id}/export"
    assert_response :ok
    assert_equal "application/zip", response.media_type
    package = response.body.b
    assert_equal "PK", package[0, 2]

    document.destroy!
    Tempfile.create(["transfer", ".zip"]) do |file|
      file.binmode
      file.write(package)
      file.rewind
      upload = Rack::Test::UploadedFile.new(file.path, "application/zip")
      post "/api/host/imports", params: { package: upload }, headers: { "Accept" => "application/json" }
    end
    assert_response :created
    assert_equal "Transfer me", response.parsed_body["title"]
    assert_includes Document.last.source, "# Transfer me"
  end

  test "invalid work packages return an unprocessable response" do
    post "/api/host/imports", params: { package: "not a ZIP archive" }, as: :json

    assert_response :unprocessable_entity
    assert_equal "This work package is invalid or exceeds import limits.", response.parsed_body["error"]
  end
end
