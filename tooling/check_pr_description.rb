#!/usr/bin/env ruby
# frozen_string_literal: true

require "json"
require "uri"

module PullRequestDescription
  REQUIRED_SECTIONS = [
    "## Summary",
    "## Why",
    "## What changed",
    "## Screenshots",
    "## Validation",
    "## Adversarial reviews",
    "## Parity",
    "## Gaps",
    "## Database / migration impact"
  ].freeze

  IMAGE_REF = /!\[[^\]]*\]\(([^)\s]+)(?:\s+[^)]*)?\)/.freeze
  HOSTED_SCREENSHOT_URL = %r!\Ahttps://(?:github\.com/user-attachments/assets/[A-Za-z0-9._-]+|user-images\.githubusercontent\.com/(?:[A-Za-z0-9._/-]|%[0-9a-f]{2})+|raw\.githubusercontent\.com/Hansespinosa2/elef/pr-screenshot-assets/(?:[A-Za-z0-9._/-]|%[0-9a-f]{2})+)\z!i.freeze
  SCREENSHOT_PATH = %r!(?:\A|/)(?:pr-shots|pr-screenshots|screenshots|desktop-library-ui-parity)(?:/|\z)!i.freeze
  SCREENSHOT_FILENAME = %r!(?:before|after|screenshot|screen-shot|capture)[^/]*\.(?:png|jpe?g|webp|gif|bmp|tiff?)\z!i.freeze
  RASTER_IMAGE = /\.(?:png|jpe?g|webp|gif|bmp|tiff?)\z/i.freeze
  PRODUCT_RASTER_ASSET_PATHS = [
    "apps/web/public/icon.png",
    "apps/desktop/src-tauri/icons/icon.png",
    "apps/web/test/fixtures/desktop/release/images/release-pixel.png",
    "apps/web/test/fixtures/performance/assets/perf-1.png",
    "apps/web/test/fixtures/performance/assets/perf-2.png",
    "apps/web/test/fixtures/performance/assets/perf-3.png",
    "apps/web/test/fixtures/performance/assets/perf-4.png"
  ].freeze

  def self.errors(body, changed_files: [])
    text = body.to_s
    errors = []

    REQUIRED_SECTIONS.each do |section|
      errors << "missing required section: #{section}" unless text.match?(/^#{Regexp.escape(section)}\s*$/i)
    end

    if text.match?(/\bnot\s+merged\b/i)
      errors << "do not record current merge status in the description; GitHub is the source of truth"
    end

    REQUIRED_SECTIONS.each do |section|
      section_body = text[/^#{Regexp.escape(section)}\s*$\n?(.*?)(?=^##\s|\z)/im, 1].to_s
      section_body = section_body.gsub(/<!--.*?-->/m, "").strip
      errors << "section is empty: #{section}" if section_body.empty?
    end

    errors.concat(screenshot_pair_errors(text))
    errors.concat(committed_screenshot_errors(changed_files))

    errors
  end

  def self.screenshot_pair_errors(text)
    section_body = text[/^## Screenshots\s*$\n?(.*?)(?=^##\s|\z)/im, 1].to_s
    section_body = section_body.gsub(/<!--.*?-->/m, "").strip
    return [] if section_body.empty?

    images = section_body.scan(IMAGE_REF).flatten
    has_before = section_body.match?(/before/i)
    has_after = section_body.match?(/after/i)
    errors = []
    if images.any? { |url| !hosted_screenshot_url?(url) }
      errors << "screenshots must use GitHub-hosted attachment URLs or the pr-screenshot-assets scratch branch; repository paths and other hosts are not accepted"
    end
    return errors if images.length >= 2 && images.all? { |url| hosted_screenshot_url?(url) } && has_before && has_after

    errors << "screenshots must include at least one before/after image pair (a Before image and an After image); screenshots are mandatory on every PR"
    errors
  end

  def self.hosted_screenshot_url?(url)
    return false unless HOSTED_SCREENSHOT_URL.match?(url)

    uri = URI.parse(url)
    decoded_path = URI::DEFAULT_PARSER.unescape(uri.path)
    segments = decoded_path.split("/", -1)
    return false if segments.any? do |segment|
      segment == "." || segment == ".." || segment.include?("\\") || segment.include?("%") || segment.match?(/[\x00-\x1f\x7f]/)
    end

    case uri.host.downcase
    when "github.com"
      segments.length == 4 && segments[1, 2] == %w[user-attachments assets] && !segments[3].empty?
    when "user-images.githubusercontent.com"
      segments.length > 1 && segments[1..].all? { |segment| !segment.empty? }
    when "raw.githubusercontent.com"
      segments.length > 4 && segments[1, 3] == %w[Hansespinosa2 elef pr-screenshot-assets] && segments[4..].all? { |segment| !segment.empty? }
    else
      false
    end
  rescue URI::InvalidURIError, ArgumentError
    false
  end

  def self.blocked_screenshot_asset_path?(path)
    normalized = path.to_s.tr("\\", "/")
    return true if SCREENSHOT_PATH.match?(normalized) || SCREENSHOT_FILENAME.match?(normalized)
    return false unless RASTER_IMAGE.match?(normalized)

    !PRODUCT_RASTER_ASSET_PATHS.include?(normalized)
  end

  def self.committed_screenshot_errors(changed_files)
    entries = Array(changed_files).select { |entry| entry.is_a?(Hash) }
    flagged = entries.filter_map do |entry|
      next if entry["status"] == "removed"

      paths = [entry["filename"], entry["previous_filename"]].compact
      paths.select { |candidate| blocked_screenshot_asset_path?(candidate) }
    end.flatten.uniq.sort
    return [] if flagged.empty?

    ["PR screenshot assets must be hosted as GitHub attachments or on the pr-screenshot-assets scratch branch, never committed to dev/main; raster files are allowed only in established product/test asset paths: #{flagged.join(', ')}"]
  end
end

if $PROGRAM_NAME == __FILE__
  begin
    changed_files = JSON.parse(ENV.fetch("PR_CHANGED_FILES", "[]"))
  rescue JSON::ParserError => error
    warn "PR_CHANGED_FILES must contain JSON from the pull request file list: #{error.message}"
    exit 1
  end
  errors = PullRequestDescription.errors(ENV.fetch("PR_BODY", ""), changed_files: changed_files)
  if errors.empty?
    puts "PR description checks passed"
  else
    warn errors.map { |error| "- #{error}" }
    exit 1
  end
end
