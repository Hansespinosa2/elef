require "digest"

module WorkAssets
  PREVIEW_WORK_ID_PLACEHOLDER = "__elef_work_id__".freeze
  PREVIEW_DIGEST_PLACEHOLDER = "__elef_asset_digest__".freeze

  module_function

  SAFE_IMAGE_CONTENT_TYPES = %w[
    image/png image/jpeg image/gif image/bmp image/tiff image/webp image/avif image/heic
  ].freeze
  SAFE_VIDEO_CONTENT_TYPES = %w[video/mp4].freeze
  SAFE_MEDIA_CONTENT_TYPES = (SAFE_IMAGE_CONTENT_TYPES + SAFE_VIDEO_CONTENT_TYPES).freeze

  def normalize_content_type(content_type)
    content_type.to_s.split(";", 2).first.to_s.strip.downcase
  end

  def safe_content_type(content_type)
    normalized = normalize_content_type(content_type)
    SAFE_MEDIA_CONTENT_TYPES.include?(normalized) ? normalized : "application/octet-stream"
  end

  def safe_inline_content_type?(content_type)
    SAFE_MEDIA_CONTENT_TYPES.include?(normalize_content_type(content_type))
  end

  def digest(blob)
    cached = blob.metadata["elef_sha256"] || blob.metadata[:elef_sha256]
    return cached if cached.present?

    calculated = Digest::SHA256.hexdigest(blob.download)
    if blob.persisted?
      new_metadata = blob.metadata.merge("elef_sha256" => calculated)
      blob.update_columns(metadata: new_metadata)
      blob.metadata = new_metadata
    end
    calculated
  rescue StandardError
    Digest::SHA256.hexdigest(blob.download)
  end

  def index(work)
    return {} unless work.respond_to?(:assets)

    blobs = work.assets.blobs
    assets = {}
    blobs.each do |blob|
      sha = digest(blob)
      filename = blob.filename.to_s
      assets[sha] = blob
      assets[filename] = blob
      assets["assets/#{filename}"] = blob
      assets["./assets/#{filename}"] = blob
      assets["/assets/#{filename}"] = blob
      assets[blob.key] = blob
      assets[blob.id.to_s] = blob
    end
    assets
  end

  def resolve_blob(work, identifier)
    return nil unless work.respond_to?(:assets) && identifier.present?

    identifier_str = identifier.to_s.strip
    cleaned = identifier_str.sub(/\Aelef-asset:/, "").sub(/\A\.?\/?assets\//, "").strip
    assets_map = index(work)

    assets_map[identifier_str] ||
      assets_map[cleaned] ||
      assets_map[File.basename(identifier_str)]
  end

  def resolver_for(work)
    assets_map = nil
    lambda do |identifier|
      assets_map ||= index(work)
      value = identifier.to_s.strip
      cleaned = value.sub(/\Aelef-asset:/, "").sub(/\A\.?\/?assets\//, "").strip
      blob = assets_map[value] || assets_map[cleaned] || assets_map[File.basename(value)]
      blob && [asset_path(work, digest(blob)), safe_content_type(blob.content_type)]
    end
  end

  def resolve_media(work, identifier)
    blob = resolve_blob(work, identifier)
    return nil unless blob

    [asset_path(work, digest(blob)), safe_content_type(blob.content_type)]
  end

  def asset_path(work, sha)
    helper = work.document? ? :media_asset_document_path : :media_asset_presentation_path
    Rails.application.routes.url_helpers.public_send(
      helper, work, sha, script_name: Rails.application.config.relative_url_root
    )
  end

  def asset_base_path(work)
    helper = work.document? ? :media_asset_document_path : :media_asset_presentation_path
    path = Rails.application.routes.url_helpers.public_send(
      helper,
      PREVIEW_WORK_ID_PLACEHOLDER,
      PREVIEW_DIGEST_PLACEHOLDER,
      script_name: Rails.application.config.relative_url_root
    )
    path.delete_suffix("/#{PREVIEW_DIGEST_PLACEHOLDER}")
  end

  def attach_upload(work, upload, content_type:, allowed_content_types: SAFE_IMAGE_CONTENT_TYPES)
    blob = ActiveStorage::Blob.create_and_upload!(
      io: upload, filename: upload.original_filename, content_type: content_type
    )
    # Analysis touches the owning work. Finish it before attachment so the
    # upload response carries the lock version autosave will actually see.
    blob.analyze
    unless allowed_content_types.include?(normalize_content_type(blob.content_type))
      blob.purge
      return nil
    end

    work.assets.attach(blob)
    blob
  end

  def markdown_source(identifier, alt:, fit:)
    safe_alt = alt.to_s.gsub(/[\r\n]+/, " ").gsub(/[\\\[\]]/) { |character| "\\#{character}" }
    "![#{safe_alt}](elef-asset:#{identifier} \"fit:#{fit}\")"
  end

  def portable_markdown(source, work)
    return source.to_s unless work.respond_to?(:assets) && source.to_s.include?("elef-asset:") && work.assets.attached?

    index_map = {}
    work.assets.blobs.each do |blob|
      sha = digest(blob)
      index_map[sha] = blob.filename.to_s
    end

    source.to_s.gsub(/!\[([^\]]*)\]\(elef-asset:([0-9a-f]{64})(?:\s+([^)]*))?\)/) do
      alt = Regexp.last_match(1)
      sha = Regexp.last_match(2)
      title = Regexp.last_match(3)
      filename = index_map[sha] || "#{sha}.png"
      title_suffix = title.present? ? " #{title}" : ""
      "![#{alt}](assets/#{filename}#{title_suffix})"
    end
  end
end
