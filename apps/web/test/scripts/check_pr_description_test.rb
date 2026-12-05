require "minitest/autorun"
require_relative "../../../../tooling/check_pr_description"

class CheckPrDescriptionTest < Minitest::Test
  VALID_BODY = <<~MARKDOWN
    ## Summary
    - Add revision-aware persistence.

    ## Why
    The editor needs recoverable drafts.

    ## What changed
    - `packages/local-store`: revision log; web host: restore banner.

    ## Screenshots
    Before: ![before](https://github.com/user-attachments/assets/before-image-id)
    After: ![after](https://github.com/user-attachments/assets/after-image-id)

    ## Validation
    - `bin/rails test`

    ## Adversarial reviews
    Round 1: PASS.

    ## Parity
    Shared package; web and desktop inherit. macOS unverified.

    ## Gaps
    None.

    ## Database / migration impact
    - Adds migrations and changes the default adapter.
  MARKDOWN

  def test_accepts_complete_description
    assert_empty PullRequestDescription.errors(VALID_BODY)
  end

  def test_requires_database_impact_section
    body = VALID_BODY.sub("## Database / migration impact\n- Adds migrations and changes the default adapter.\n", "")

    assert_includes PullRequestDescription.errors(body), "missing required section: ## Database / migration impact"
  end

  def test_rejects_screenshot_less_body
    body = VALID_BODY.sub(
      "## Screenshots\nBefore: ![before](https://github.com/user-attachments/assets/before-image-id)\nAfter: ![after](https://github.com/user-attachments/assets/after-image-id)\n",
      "## Screenshots\nNone — no visual change (persistence-only).\n"
    )

    assert_includes(
      PullRequestDescription.errors(body),
      "screenshots must include at least one before/after image pair (a Before image and an After image); screenshots are mandatory on every PR"
    )
  end

  def test_rejects_single_screenshot
    body = VALID_BODY.sub(
      "After: ![after](https://github.com/user-attachments/assets/after-image-id)\n",
      ""
    )

    assert_includes(
      PullRequestDescription.errors(body),
      "screenshots must include at least one before/after image pair (a Before image and an After image); screenshots are mandatory on every PR"
    )
  end

  def test_accepts_multiple_screenshot_pairs
    body = VALID_BODY.sub(
      "After: ![after](https://github.com/user-attachments/assets/after-image-id)\n",
      "After: ![after](https://github.com/user-attachments/assets/after-image-id)\nBefore: ![step 2 before](https://raw.githubusercontent.com/Hansespinosa2/elef/pr-screenshot-assets/pr-shots/before2.png)\nAfter: ![step 2 after](https://raw.githubusercontent.com/Hansespinosa2/elef/pr-screenshot-assets/pr-shots/after2.png)\n"
    )

    assert_empty PullRequestDescription.errors(body)
  end

  def test_accepts_screenshots_hosted_on_the_scratch_assets_branch
    body = VALID_BODY
      .sub("https://github.com/user-attachments/assets/before-image-id", "https://raw.githubusercontent.com/Hansespinosa2/elef/pr-screenshot-assets/pr-shots/before.png")
      .sub("https://github.com/user-attachments/assets/after-image-id", "https://raw.githubusercontent.com/Hansespinosa2/elef/pr-screenshot-assets/pr-shots/after.png")

    assert_empty PullRequestDescription.errors(body)
  end

  def test_accepts_percent_encoded_scratch_asset_filenames
    body = VALID_BODY
      .sub("https://github.com/user-attachments/assets/before-image-id", "https://raw.githubusercontent.com/Hansespinosa2/elef/pr-screenshot-assets/pr-shots/before%20image.png")
      .sub("https://github.com/user-attachments/assets/after-image-id", "https://raw.githubusercontent.com/Hansespinosa2/elef/pr-screenshot-assets/pr-shots/after%20image.png")

    assert_empty PullRequestDescription.errors(body)
  end

  def test_rejects_encoded_path_traversal_in_scratch_asset_urls
    body = VALID_BODY.sub(
      "https://github.com/user-attachments/assets/before-image-id",
      "https://raw.githubusercontent.com/Hansespinosa2/elef/pr-screenshot-assets/pr-shots/%2e%2e/secret.png"
    )

    assert_includes(
      PullRequestDescription.errors(body),
      "screenshots must use GitHub-hosted attachment URLs or the pr-screenshot-assets scratch branch; repository paths and other hosts are not accepted"
    )
  end

  def test_rejects_unhosted_screenshot_urls
    body = VALID_BODY.sub("https://github.com/user-attachments/assets/before-image-id", "screenshots/before.png")

    assert_includes(
      PullRequestDescription.errors(body),
      "screenshots must use GitHub-hosted attachment URLs or the pr-screenshot-assets scratch branch; repository paths and other hosts are not accepted"
    )
  end

  def test_blocks_added_and_renamed_screenshot_assets
    changed_files = [
      { "filename" => "assets/pr-shots/new-before.png", "status" => "added" },
      { "filename" => "assets/product/evidence.png", "previous_filename" => "desktop-library-ui-parity/after.png", "status" => "renamed" }
    ]

    error = PullRequestDescription.errors(VALID_BODY, changed_files: changed_files).find do |message|
      message.start_with?("PR screenshot assets must be hosted")
    end

    assert_includes error, "assets/pr-shots/new-before.png"
    assert_includes error, "desktop-library-ui-parity/after.png"
  end

  def test_blocks_raster_evidence_with_arbitrary_names_and_case
    changed_files = [
      { "filename" => "docs/review/evidence.png", "status" => "added" },
      { "filename" => "docs/review/AFTER.PNG", "status" => "added" }
    ]

    error = PullRequestDescription.errors(VALID_BODY, changed_files: changed_files).find do |message|
      message.start_with?("PR screenshot assets must be hosted")
    end

    assert_includes error, "docs/review/AFTER.PNG"
    assert_includes error, "docs/review/evidence.png"
  end

  def test_allows_established_product_and_test_raster_assets
    changed_files = [
      { "filename" => "apps/web/public/icon.png", "status" => "added" },
      { "filename" => "apps/desktop/src-tauri/icons/icon.png", "status" => "added" },
      { "filename" => "apps/web/test/fixtures/desktop/release/images/release-pixel.png", "status" => "added" },
      { "filename" => "apps/web/test/fixtures/performance/assets/perf-1.png", "status" => "added" },
      { "filename" => "apps/web/test/fixtures/performance/assets/perf-2.png", "status" => "added" },
      { "filename" => "apps/web/test/fixtures/performance/assets/perf-3.png", "status" => "added" },
      { "filename" => "apps/web/test/fixtures/performance/assets/perf-4.png", "status" => "added" }
    ]

    assert_empty PullRequestDescription.errors(VALID_BODY, changed_files: changed_files)
  end

  def test_blocks_arbitrary_raster_files_inside_product_asset_directories
    changed_files = [
      { "filename" => "apps/web/test/fixtures/review/evidence.png", "status" => "added" },
      { "filename" => "apps/web/test/fixtures/performance/assets/extra.png", "status" => "added" },
      { "filename" => "apps/desktop/src-tauri/icons/evidence.png", "status" => "added" }
    ]

    error = PullRequestDescription.errors(VALID_BODY, changed_files: changed_files).find do |message|
      message.start_with?("PR screenshot assets must be hosted")
    end

    assert_includes error, "apps/web/test/fixtures/review/evidence.png"
    assert_includes error, "apps/web/test/fixtures/performance/assets/extra.png"
    assert_includes error, "apps/desktop/src-tauri/icons/evidence.png"
  end

  def test_allows_deleting_legacy_screenshot_assets
    changed_files = [
      { "filename" => "assets/pr-shots/before.png", "status" => "removed" },
      { "filename" => "desktop-library-ui-parity/after.png", "status" => "removed" }
    ]

    assert_empty PullRequestDescription.errors(VALID_BODY, changed_files: changed_files)
  end

  def test_requires_evidence_sections
    body = VALID_BODY.sub("## Screenshots\nBefore: ![before](https://github.com/user-attachments/assets/before-image-id)\nAfter: ![after](https://github.com/user-attachments/assets/after-image-id)\n\n", "")
      .sub("## Adversarial reviews\nRound 1: PASS.\n\n", "")
      .sub("## Parity\nShared package; web and desktop inherit. macOS unverified.\n\n", "")
      .sub("## Gaps\nNone.\n\n", "")
      .sub("## What changed\n- `packages/local-store`: revision log; web host: restore banner.\n\n", "")

    errors = PullRequestDescription.errors(body)
    assert_includes errors, "missing required section: ## What changed"
    assert_includes errors, "missing required section: ## Screenshots"
    assert_includes errors, "missing required section: ## Adversarial reviews"
    assert_includes errors, "missing required section: ## Parity"
    assert_includes errors, "missing required section: ## Gaps"
  end

  def test_rejects_current_merge_status
    body = VALID_BODY + "\nThis PR is intentionally opened for review and is not merged.\n"

    assert_includes PullRequestDescription.errors(body), "do not record current merge status in the description; GitHub is the source of truth"
  end
end
