require "digest"
require "fileutils"
require "json"
require "marcel"
require "pathname"
require "tempfile"
require "tmpdir"
require "zip"

module WorkPackage
  class ImportConflict < StandardError; end
  class InvalidPackage < ArgumentError; end

  class Importer
    MAX_ARCHIVE_FILE_BYTES = 600 * 1024 * 1024
    MAX_ARCHIVE_UNCOMPRESSED_BYTES = 500 * 1024 * 1024
    MAX_ARCHIVE_ENTRIES = 10_000
    MAX_ARCHIVE_COMPRESSION_RATIO = 1_000
    MAX_ARCHIVE_RATIO_CHECK_BYTES = 1024 * 1024
    MAX_ARCHIVE_ENTRY_BYTES = 50 * 1024 * 1024
    ARCHIVE_READ_CHUNK_BYTES = 64 * 1024
    ZIP_EOCD_SIGNATURE = "PK\x05\x06".b.freeze
    ZIP64_EOCD_LOCATOR_SIGNATURE = "PK\x06\x07".b.freeze
    ZIP64_EOCD_SIGNATURE = "PK\x06\x06".b.freeze
    ZIP_CENTRAL_DIRECTORY_SIGNATURE = "PK\x01\x02".b.freeze
    ZIP_LOCAL_FILE_SIGNATURE = "PK\x03\x04".b.freeze
    ZIP_EOCD_HEADER_BYTES = 22
    ZIP_EOCD_MAX_COMMENT_BYTES = 65_535
    ZIP64_EOCD_LOCATOR_BYTES = 20
    ZIP64_EOCD_MIN_BYTES = 56
    ZIP_CENTRAL_DIRECTORY_HEADER_BYTES = 46
    ZIP_LOCAL_FILE_HEADER_BYTES = 30
    MAX_ARCHIVE_ENTRY_NAME_BYTES = 4 * 1024
    MAX_ARCHIVE_TOTAL_NAME_BYTES = 16 * 1024 * 1024
    MAX_ARCHIVE_ENTRY_METADATA_BYTES = 16 * 1024
    MAX_ARCHIVE_CENTRAL_METADATA_BYTES = 32 * 1024 * 1024
    MAX_ASSET_FILENAME_BYTES = 255
    MAX_ASSET_IDENTIFIER_BYTES = 128
    MAX_DOCUMENT_ALIAS_BYTES = 256
    MAX_MANIFEST_JSON_BYTES = 4 * 1024 * 1024
    MAX_METADATA_JSON_BYTES = 4 * 1024 * 1024
    MAX_JSON_NESTING = 100
    MAX_JSON_TOKENS = 500_000
    JSON_TOKEN_SEPARATOR_BYTES = [0x7d, 0x5d, 0x3a, 0x2c, 0x20, 0x09, 0x0a, 0x0d].freeze

    def self.call(package, workspace: Workspace.default)
      new(package, workspace: workspace).call
    end

    def initialize(package, workspace:)
      @package = package
      @workspace = workspace
    end

    def call
      entries = read_entries
      manifest = read_json_entry!(entries, "manifest.json", MAX_MANIFEST_JSON_BYTES)
      metadata = read_json_entry!(entries, "metadata.json", MAX_METADATA_JSON_BYTES)
      unless manifest.is_a?(Hash) && metadata.is_a?(Hash)
        raise ArgumentError, "Work package manifest and metadata must be JSON objects"
      end
      work_data = manifest.fetch("work")
      raise ArgumentError, "Work package work metadata must be a JSON object" unless work_data.is_a?(Hash)
      source = read_entry!(entries, "source.md")
      validate_manifest_declarations!(manifest, metadata, work_data, source, entries)
      ensure_does_not_replace_existing!(work_data, metadata)

      work = build_work(work_data, source, metadata)
      Work.transaction do
        work.save!
        import_details(work, metadata)
        import_revisions(work, manifest, entries)
      end
      import_assets(work, manifest, entries)
      work.reload
      Work.transaction do
        import_release(work, manifest, entries)
        import_aliases(work, metadata)
        import_lineage(work, metadata)
      end
      work.reload
    rescue InvalidPackage
      work&.reload&.destroy! if work&.persisted?
      raise
    rescue ArgumentError, JSON::ParserError, KeyError, TypeError => error
      work&.reload&.destroy! if work&.persisted?
      raise InvalidPackage, error.message
    rescue StandardError
      work&.reload&.destroy! if work&.persisted?
      raise
    ensure
      FileUtils.remove_entry(@entries_directory) if @entries_directory && File.directory?(@entries_directory)
      @entries_directory = nil
    end

    private

    def read_entries
      with_archive_file do |path|
        Zip::File.open(path) do |zip|
          extract_entries(zip)
        end
      end
    rescue Zip::Error => error
      raise InvalidPackage, "Work package is not a valid ZIP archive: #{error.message}"
    end

    def with_archive_file
      path = package_file_path
      if path
        ensure_archive_file_size!(File.size(path))
        ensure_archive_entry_count!(path)
        return yield path
      end

      input = @package.respond_to?(:read) ? @package : nil
      raise ArgumentError, "Work package must be a readable ZIP file" unless input

      original_position = input.pos if input.respond_to?(:pos)
      input.rewind if input.respond_to?(:rewind)
      Tempfile.create(["elef-work-package-", ".zip"]) do |temporary|
        temporary.binmode
        known_size = input.size if input.respond_to?(:size)
        ensure_archive_file_size!(known_size) if known_size

        total_size = 0
        while (chunk = input.read(ARCHIVE_READ_CHUNK_BYTES))
          total_size += chunk.bytesize
          ensure_archive_file_size!(total_size)
          temporary.write(chunk)
        end
        temporary.flush
        ensure_archive_entry_count!(temporary.path)
        yield temporary.path
      end
    ensure
      input.seek(original_position) if input && original_position && input.respond_to?(:seek)
    end

    def package_file_path
      candidate = if @package.is_a?(String)
        @package
      elsif @package.respond_to?(:path)
        @package.path
      elsif @package.respond_to?(:to_path)
        @package.to_path
      end
      candidate.to_s if candidate.present? && File.file?(candidate)
    end

    def ensure_archive_file_size!(size)
      if size.to_i > MAX_ARCHIVE_FILE_BYTES
        raise ArgumentError, "Work package exceeds the 600 MB compressed archive limit"
      end
    end

    # rubyzip materializes every central-directory record while opening a file.
    # Check the bounded end-of-directory metadata first so the entry-count cap
    # also bounds that allocation, including Zip64 archives.
    def ensure_archive_entry_count!(path)
      file_size = File.size(path)
      tail_size = [file_size, ZIP_EOCD_HEADER_BYTES + ZIP_EOCD_MAX_COMMENT_BYTES + ZIP64_EOCD_LOCATOR_BYTES].min

      File.open(path, "rb") do |file|
        file.seek(file_size - tail_size)
        tail = file.read(tail_size)
        eocd_index = end_of_central_directory_index(tail)
        raise ArgumentError, "Work package is not a valid ZIP archive" unless eocd_index

        eocd = tail.byteslice(eocd_index, ZIP_EOCD_HEADER_BYTES)
        disk_number, central_directory_disk, entries_on_disk, entry_count = eocd.byteslice(4, 8).unpack("v4")
        directory_size, directory_offset = eocd.byteslice(12, 8).unpack("V2")
        unless disk_number.zero? && central_directory_disk.zero?
          raise ArgumentError, "Multi-disk work package archives are not supported"
        end
        if entries_on_disk != entry_count && entries_on_disk != 0xffff && entry_count != 0xffff
          raise ArgumentError, "Work package is not a valid ZIP archive"
        end

        if [entries_on_disk, entry_count].include?(0xffff) ||
            [directory_size, directory_offset].include?(0xffffffff)
          zip64 = zip64_archive_directory(
            file,
            file_size,
            tail,
            file_size - tail_size,
            eocd_index,
            file_size - tail_size + eocd_index
          )
          entry_count = zip64.fetch(:entry_count)
          directory_size = zip64.fetch(:directory_size)
          directory_offset = zip64.fetch(:directory_offset)
        end

        if entry_count > MAX_ARCHIVE_ENTRIES
          raise ArgumentError, "Work package exceeds the 10,000 entry limit"
        end

        preflight_central_directory!(file, file_size, entry_count, directory_offset, directory_size)
      end
    end

    def end_of_central_directory_index(tail)
      index = tail.rindex(ZIP_EOCD_SIGNATURE)
      return nil unless index && tail.bytesize - index >= ZIP_EOCD_HEADER_BYTES

      comment_size = tail.byteslice(index + 20, 2).unpack1("v")
      index if index + ZIP_EOCD_HEADER_BYTES + comment_size == tail.bytesize
    end

    def zip64_archive_directory(file, file_size, tail, tail_offset, eocd_index, eocd_offset)
      locator_offset = eocd_offset - ZIP64_EOCD_LOCATOR_BYTES
      if locator_offset.negative?
        raise ArgumentError, "Work package is not a valid Zip64 archive"
      end

      locator_index = tail.rindex(ZIP64_EOCD_LOCATOR_SIGNATURE, eocd_index - 1)
      unless locator_index == eocd_index - ZIP64_EOCD_LOCATOR_BYTES
        raise ArgumentError, "Work package has ambiguous Zip64 directory metadata"
      end

      file.seek(locator_offset)
      locator = file.read(ZIP64_EOCD_LOCATOR_BYTES)
      unless locator&.bytesize == ZIP64_EOCD_LOCATOR_BYTES && locator.start_with?(ZIP64_EOCD_LOCATOR_SIGNATURE)
        raise ArgumentError, "Work package is missing Zip64 directory metadata"
      end

      locator_disk = locator.byteslice(4, 4).unpack1("V")
      zip64_directory_offset = locator.byteslice(8, 8).unpack1("Q<")
      disk_count = locator.byteslice(16, 4).unpack1("V")
      unless locator_disk.zero? && disk_count == 1 && zip64_directory_offset + ZIP64_EOCD_MIN_BYTES == locator_offset &&
          zip64_directory_offset + ZIP64_EOCD_MIN_BYTES <= file_size
        raise ArgumentError, "Work package has invalid Zip64 directory metadata"
      end

      expected_zip64_tail_index = zip64_directory_offset - tail_offset
      actual_zip64_tail_index = tail.rindex(ZIP64_EOCD_SIGNATURE, locator_index - 1)
      if (expected_zip64_tail_index >= 0 && actual_zip64_tail_index != expected_zip64_tail_index) ||
          (expected_zip64_tail_index.negative? && actual_zip64_tail_index)
        raise ArgumentError, "Work package has ambiguous Zip64 directory metadata"
      end

      file.seek(zip64_directory_offset)
      zip64_directory = file.read(ZIP64_EOCD_MIN_BYTES)
      unless zip64_directory&.bytesize == ZIP64_EOCD_MIN_BYTES && zip64_directory.start_with?(ZIP64_EOCD_SIGNATURE)
        raise ArgumentError, "Work package has invalid Zip64 directory metadata"
      end

      record_size = zip64_directory.byteslice(4, 8).unpack1("Q<")
      directory_disk, directory_start_disk = zip64_directory.byteslice(16, 8).unpack("V2")
      entries_on_disk, entry_count = zip64_directory.byteslice(24, 16).unpack("Q<2")
      unless record_size == ZIP64_EOCD_MIN_BYTES - 12 && directory_disk.zero? && directory_start_disk.zero? &&
          entries_on_disk == entry_count
        raise ArgumentError, "Work package has invalid Zip64 directory metadata"
      end

      {
        entry_count:,
        directory_size: zip64_directory.byteslice(40, 8).unpack1("Q<"),
        directory_offset: zip64_directory.byteslice(48, 8).unpack1("Q<")
      }
    end

    def preflight_central_directory!(file, file_size, entry_count, directory_offset, directory_size)
      if directory_offset > file_size || directory_size > file_size - directory_offset
        raise ArgumentError, "Work package has invalid central-directory bounds"
      end

      directory_end = directory_offset + directory_size
      if entry_count * ZIP_CENTRAL_DIRECTORY_HEADER_BYTES > directory_size
        raise ArgumentError, "Work package has invalid central-directory bounds"
      end

      position = directory_offset
      total_name_bytes = 0
      total_central_metadata_bytes = 0
      total_local_metadata_bytes = 0
      local_header_offsets = {}

      entry_count.times do
        if position + ZIP_CENTRAL_DIRECTORY_HEADER_BYTES > directory_end
          raise ArgumentError, "Work package has a truncated central directory"
        end

        file.seek(position)
        header = file.read(ZIP_CENTRAL_DIRECTORY_HEADER_BYTES)
        unless header&.bytesize == ZIP_CENTRAL_DIRECTORY_HEADER_BYTES && header.start_with?(ZIP_CENTRAL_DIRECTORY_SIGNATURE)
          raise ArgumentError, "Work package has an invalid central-directory entry"
        end

        name_bytes, extra_bytes, comment_bytes = header.byteslice(28, 6).unpack("v3")
        entry_metadata_bytes = name_bytes + extra_bytes + comment_bytes
        if name_bytes > MAX_ARCHIVE_ENTRY_NAME_BYTES
          raise ArgumentError, "Work package archive entry name exceeds the 4 KB limit"
        end
        if entry_metadata_bytes > MAX_ARCHIVE_ENTRY_METADATA_BYTES
          raise ArgumentError, "Work package central-directory entry metadata exceeds the 16 KB limit"
        end

        total_name_bytes += name_bytes
        total_central_metadata_bytes += entry_metadata_bytes
        if total_name_bytes > MAX_ARCHIVE_TOTAL_NAME_BYTES
          raise ArgumentError, "Work package archive entry names exceed the 16 MB total limit"
        end
        if total_central_metadata_bytes > MAX_ARCHIVE_CENTRAL_METADATA_BYTES
          raise ArgumentError, "Work package central-directory metadata exceeds the 32 MB total limit"
        end

        local_header_offset = header.byteslice(42, 4).unpack1("V")
        if local_header_offset == 0xffffffff || local_header_offsets.key?(local_header_offset)
          raise ArgumentError, "Work package contains an invalid or duplicate local entry header"
        end
        local_header_offsets[local_header_offset] = true
        total_local_metadata_bytes += validate_local_header_metadata!(
          file,
          file_size,
          directory_offset,
          local_header_offset,
          name_bytes
        )
        if total_local_metadata_bytes > MAX_ARCHIVE_CENTRAL_METADATA_BYTES
          raise ArgumentError, "Work package local-header metadata exceeds the 32 MB total limit"
        end

        position += ZIP_CENTRAL_DIRECTORY_HEADER_BYTES + entry_metadata_bytes
      end

      unless position == directory_end
        raise ArgumentError, "Work package has an invalid central-directory size"
      end
    end

    def validate_local_header_metadata!(file, file_size, directory_offset, local_header_offset, central_name_bytes)
      if local_header_offset + ZIP_LOCAL_FILE_HEADER_BYTES > file_size || local_header_offset >= directory_offset
        raise ArgumentError, "Work package has an invalid local entry header"
      end

      file.seek(local_header_offset)
      header = file.read(ZIP_LOCAL_FILE_HEADER_BYTES)
      unless header&.bytesize == ZIP_LOCAL_FILE_HEADER_BYTES && header.start_with?(ZIP_LOCAL_FILE_SIGNATURE)
        raise ArgumentError, "Work package has an invalid local entry header"
      end

      name_bytes, extra_bytes = header.byteslice(26, 4).unpack("v2")
      if name_bytes != central_name_bytes || name_bytes > MAX_ARCHIVE_ENTRY_NAME_BYTES
        raise ArgumentError, "Work package has inconsistent local entry metadata"
      end
      if name_bytes + extra_bytes > MAX_ARCHIVE_ENTRY_METADATA_BYTES ||
          local_header_offset + ZIP_LOCAL_FILE_HEADER_BYTES + name_bytes + extra_bytes > file_size
        raise ArgumentError, "Work package local-header metadata exceeds the 16 KB limit"
      end

      name_bytes + extra_bytes
    end

    def extract_entries(zip)
      entries = zip.entries
      if entries.empty?
        raise ArgumentError, "Work package archive is empty"
      end
      if entries.length > MAX_ARCHIVE_ENTRIES
        raise ArgumentError, "Work package exceeds the 10,000 entry limit"
      end

      @entries_directory = Dir.mktmpdir("elef-work-package-entries-")
      entries_to_extract = []
      normalized_names = {}
      total_size = 0

      entries.each_with_index do |entry, index|
        name, is_directory = normalized_entry_name(entry)
        if normalized_names.key?(name)
          raise ArgumentError, "Work package contains a duplicate archive entry"
        end
        normalized_names[name] = true

        if entry.encrypted? || entry.symlink?
          raise ArgumentError, "Work package contains an encrypted or symbolic-link entry"
        end

        declared_size = entry.size.to_i
        if is_directory
          raise ArgumentError, "Work package contains a non-empty directory entry" unless declared_size.zero?
          next
        end

        if declared_size > MAX_ARCHIVE_ENTRY_BYTES
          raise ArgumentError, "Work package archive entry exceeds the 50 MB limit"
        end
        compressed_size = entry.compressed_size.to_i
        if declared_size >= MAX_ARCHIVE_RATIO_CHECK_BYTES &&
            (compressed_size.zero? || declared_size > compressed_size * MAX_ARCHIVE_COMPRESSION_RATIO)
          raise ArgumentError, "Work package contains an excessive compression ratio"
        end

        total_size += declared_size
        if total_size > MAX_ARCHIVE_UNCOMPRESSED_BYTES
          raise ArgumentError, "Work package exceeds the 500 MB uncompressed archive limit"
        end

        entries_to_extract << [entry, name, index, declared_size]
      end

      entry_paths = {}
      extracted_size = 0
      entries_to_extract.each do |entry, name, index, declared_size|
        entry_path = File.join(@entries_directory, index.to_s)
        actual_size = stream_entry(entry, entry_path, declared_size, extracted_size)
        unless actual_size == declared_size
          raise ArgumentError, "Work package archive entry size does not match its directory"
        end
        extracted_size += actual_size
        entry_paths[name] = entry_path
      end

      entry_paths
    end

    def normalized_entry_name(entry)
      raw_name = entry.name.to_s
      is_directory = entry.directory? || raw_name.end_with?("/")
      name = is_directory ? raw_name.delete_suffix("/") : raw_name
      parts = name.split("/", -1)
      if name.empty? || name.include?("\\") || name.include?("\0") || name.match?(/\A[A-Za-z]:/) ||
          name.start_with?("/") || parts.any? { |part| part.empty? || part == "." || part == ".." || part.include?(":") }
        raise ArgumentError, "Work package contains an unsafe archive entry name"
      end
      [name, is_directory]
    end

    def stream_entry(entry, path, declared_size, previous_total)
      actual_size = 0
      input = entry.get_input_stream
      File.open(path, "wb") do |output|
        while (chunk = input.read(ARCHIVE_READ_CHUNK_BYTES))
          break if chunk.empty?
          actual_size += chunk.bytesize
          if actual_size > declared_size || previous_total + actual_size > MAX_ARCHIVE_UNCOMPRESSED_BYTES
            raise ArgumentError, "Work package exceeds its declared archive limits"
          end
          output.write(chunk)
        end
      end
      actual_size
    ensure
      input&.close
    end

    def read_entry!(entries, name)
      path = entries.fetch(name)
      File.binread(path)
    end

    def read_json_entry!(entries, name, maximum_bytes)
      path = entries.fetch(name)
      if File.size(path) > maximum_bytes
        raise ArgumentError, "Work package #{name} exceeds the #{maximum_bytes / (1024 * 1024)} MB JSON limit"
      end

      json = File.binread(path)
      validate_json_token_count!(json, name)
      JSON.parse(json, max_nesting: MAX_JSON_NESTING)
    end

    def validate_json_token_count!(json, name)
      token_count = 0
      in_string = false
      escaped = false
      index = 0

      while index < json.bytesize
        byte = json.getbyte(index)
        if in_string
          if escaped
            escaped = false
          elsif byte == 0x5c
            escaped = true
          elsif byte == 0x22
            in_string = false
          end
        elsif byte == 0x22
          token_count += 1
          in_string = true
        elsif byte == 0x7b || byte == 0x5b
          token_count += 1
        elsif JSON_TOKEN_SEPARATOR_BYTES.include?(byte)
          # Structural separators and JSON whitespace are not values.
        else
          token_count += 1
          index += 1
          while index < json.bytesize && !JSON_TOKEN_SEPARATOR_BYTES.include?(json.getbyte(index))
            index += 1
          end
          next
        end

        if token_count > MAX_JSON_TOKENS
          raise ArgumentError, "Work package #{name} exceeds the 500,000 JSON structure item limit"
        end
        index += 1
      end
    end

    def read_entry(entries, name)
      path = entries[name]
      path && File.binread(path)
    end

    def validate_manifest_declarations!(manifest, metadata, work_data, source, entries)
      unless %w[document presentation].include?(work_data["kind"])
        raise ArgumentError, "Work package has an unsupported work kind"
      end

      assets = bounded_manifest_array!(manifest.fetch("assets", []), "assets")
      revisions = bounded_manifest_array!(manifest.fetch("revisions", []), "revisions")
      release_data = manifest["published_release"]
      if release_data && !release_data.is_a?(Hash)
        raise ArgumentError, "Work package published release must be a JSON object"
      end
      release_assets = bounded_manifest_array!(release_data&.fetch("asset_manifest", []) || [], "release asset manifest")
      release_settings = release_data&.fetch("settings", {}) || {}
      unless release_settings.is_a?(Hash)
        raise ArgumentError, "Work package release settings must be a JSON object"
      end

      validate_asset_declarations!(assets, entries)
      validate_revision_declarations!(revisions)
      validate_release_asset_declarations!(release_assets)

      %w[document presentation].each do |section|
        if metadata.key?(section) && !metadata[section].is_a?(Hash)
          raise ArgumentError, "Work package #{section} metadata must be a JSON object"
        end
      end
      document = metadata.fetch("document", {})
      presentation = metadata.fetch("presentation", {})
      metadata_aliases = bounded_manifest_array!(document&.fetch("aliases", []) || [], "document aliases")
      validate_string_declarations!(metadata_aliases, "document alias", MAX_DOCUMENT_ALIAS_BYTES, unique: true)

      if work_data["kind"] == "document"
        source_aliases = Source::Document.portable_document_link_metadata(source)[:aliases]
        bounded_manifest_array!(source_aliases, "source document aliases")
        validate_string_declarations!(source_aliases, "source document alias", MAX_DOCUMENT_ALIAS_BYTES, unique: false)
      else
        settings = presentation.fetch("settings", {}) || {}
        lineage = presentation["lineage"]
        unless settings.is_a?(Hash) && (lineage.nil? || lineage.is_a?(Hash))
          raise ArgumentError, "Work package presentation metadata is invalid"
        end
      end
    end

    def bounded_manifest_array!(value, label)
      unless value.is_a?(Array)
        raise ArgumentError, "Work package #{label} must be a JSON array"
      end
      if value.length > MAX_ARCHIVE_ENTRIES
        raise ArgumentError, "Work package #{label} exceeds the 10,000 item limit"
      end
      value
    end

    def validate_asset_declarations!(assets, entries)
      paths = {}
      resolved_paths = {}
      filenames = {}
      identifiers = {}

      assets.each do |asset|
        raise ArgumentError, "Work package asset declarations must be JSON objects" unless asset.is_a?(Hash)

        path = asset["path"]
        filename = asset["filename"]
        unless path.is_a?(String) && path.present? && path.bytesize <= MAX_ARCHIVE_ENTRY_NAME_BYTES
          raise ArgumentError, "Work package asset path is invalid"
        end
        unless filename.is_a?(String) && filename.present? && filename.bytesize <= MAX_ASSET_FILENAME_BYTES
          raise ArgumentError, "Work package asset filename exceeds the 255 byte limit"
        end
        raise ArgumentError, "Work package contains a duplicate asset path" if paths.key?(path)

        paths[path] = true
        clean_filename = filename.gsub(/[^a-zA-Z0-9_.-]/, "_")
        filename_key = clean_filename.downcase
        raise ArgumentError, "Work package contains a duplicate asset filename" if filenames.key?(filename_key)

        filenames[filename_key] = true
        entry_path = entries[path] || entries["assets/#{filename}"] || entries["assets/#{clean_filename}"]
        if entry_path
          raise ArgumentError, "Work package contains duplicate asset declarations" if resolved_paths.key?(entry_path)

          resolved_paths[entry_path] = true
        end

        %w[id key].each do |field|
          value = asset[field]
          next if value.blank?

          identifier = value.to_s
          if identifier.bytesize > MAX_ASSET_IDENTIFIER_BYTES || identifiers.key?(identifier)
            raise ArgumentError, "Work package contains an invalid or duplicate asset identifier"
          end
          identifiers[identifier] = true
        end
      end
    end

    def validate_revision_declarations!(revisions)
      ids = {}
      revisions.each do |revision|
        raise ArgumentError, "Work package revision declarations must be JSON objects" unless revision.is_a?(Hash)

        id = revision["id"].to_s
        if id.empty? || id.bytesize > MAX_ASSET_IDENTIFIER_BYTES || ids.key?(id)
          raise ArgumentError, "Work package contains an invalid or duplicate revision identifier"
        end
        ids[id] = true
      end
    end

    def validate_release_asset_declarations!(assets)
      assets.each do |asset|
        unless asset.is_a?(Hash)
          raise ArgumentError, "Work package release asset declarations must be JSON objects"
        end
      end
    end

    def validate_string_declarations!(values, label, max_bytes, unique:)
      seen = {}
      values.each do |value|
        unless value.is_a?(String) && value.bytesize <= max_bytes
          raise ArgumentError, "Work package #{label} is invalid or exceeds the #{max_bytes} byte limit"
        end
        normalized = value.strip.downcase
        if unique && seen.key?(normalized)
          raise ArgumentError, "Work package contains a duplicate #{label}"
        end
        seen[normalized] = true
      end
    end

    def ensure_does_not_replace_existing!(work_data, metadata)
      if work_data["document_key"].present? && DocumentDetail.exists?(document_key: work_data["document_key"])
        raise ImportConflict, "A document with this stable identity already exists"
      end
      if work_data["kind"] == "document" && Work.documents.exists?(workspace: @workspace, title: work_data["title"])
        raise ImportConflict, "A document with this title already exists in this workspace"
      end
      sample_id = metadata.dig("presentation", "sample_id")
      if sample_id.present? && PresentationDetail.exists?(sample_id: sample_id)
        raise ImportConflict, "A presentation with sample id #{sample_id} already exists"
      end
      alias_names = metadata.dig("document", "aliases").to_a
      aliases_exist = alias_names.each_slice(250).any? do |batch|
        DocumentAlias.where(workspace: @workspace, alias_name: batch).exists?
      end
      if aliases_exist
        raise ImportConflict, "One of the document aliases already exists in this workspace"
      end
    end

    def build_work(work_data, source, metadata)
      if work_data["kind"] == "document"
        document = metadata.fetch("document", {})
        existing = Source::Document.portable_document_link_metadata(source)
        source = Source::Document.with_portable_document_link_metadata(
          source,
          document_key: document["document_key"].presence || existing[:document_key],
          aliases: existing[:aliases] + Array(document["aliases"])
        )
      end
      klass = work_data["kind"] == "document" ? Document : Presentation
      work = klass.new(
        workspace: @workspace,
        title: work_data["title"],
        source: source
      )
      work.set_initial_revision_metadata(reason: "import", metadata: { imported_work_id: work_data["id"] })
      work
    end

    def import_revisions(work, manifest, entries)
      @revisions_by_digest = { work.latest_checkpoint.source_digest => work.latest_checkpoint }
      revisions = manifest.fetch("revisions", [])
      revisions.reverse_each do |data|
        source = read_entry(entries, "revisions/#{data["id"]}.md")
        next unless source

        existing = work.work_revisions.find_by(source_digest: WorkRevision.digest(source))
        if existing
          @revisions_by_digest[existing.source_digest] = existing
          next
        end

        parent_revision = if data.key?("parent_source_digest")
          @revisions_by_digest[data["parent_source_digest"]]
        else
          work.latest_checkpoint
        end
        base_revision = @revisions_by_digest[data["base_source_digest"]]

        revision = work.work_revisions.create!(
          workspace: @workspace,
          parent_revision: parent_revision,
          base_revision: base_revision,
          source: source,
          source_digest: WorkRevision.digest(source),
          reason: WorkRevision::REASONS.include?(data["reason"]) ? data["reason"] : "import",
          status: %w[recovery restore fork-origin].include?(data["status"]) ? data["status"] : "checkpoint",
          edit_session_id: data["edit_session_id"],
          metadata: { imported_revision_id: data["id"] }
        )
        @revisions_by_digest[revision.source_digest] = revision
      end
      latest_digest = manifest.dig("latest_checkpoint", "source_digest")
      latest = @revisions_by_digest[latest_digest] || work.latest_checkpoint
      work.update_columns(latest_checkpoint_id: latest.id) if latest
    end

    def import_details(work, metadata)
      if work.document?
        document = metadata.fetch("document", {})
        key = document["document_key"].presence
        work.document_detail.update!(document_key: key) if key
        return
      end

      data = metadata.fetch("presentation", {})
      detail = work.presentation_detail
      detail.update!(
        settings: data["settings"] || {},
        sample_id: data["sample_id"].presence
      )
      work.update_columns(sample_id: detail.sample_id) if work.has_attribute?(:sample_id)
    end

    def import_aliases(work, metadata)
      return unless work.document?

      Work.authorize_derived_metadata_writer!
      work.document_aliases.delete_all
      alias_names = metadata.dig("document", "aliases").to_a
      unless alias_names.empty?
        timestamp = Time.current
        DocumentAlias.insert_all!(alias_names.map do |alias_name|
          {
            workspace_id: @workspace.id,
            work_id: work.id,
            alias_name: alias_name,
            created_at: timestamp,
            updated_at: timestamp
          }
        end)
      end
      work.refresh_search_aliases!
    end

    def import_assets(work, manifest, entries)
      @asset_blobs_by_key = {}
      manifest.fetch("assets", []).each do |asset|
        path = asset.fetch("path")
        filename = asset.fetch("filename")
        clean_filename = filename.to_s.gsub(/[^a-zA-Z0-9_.-]/, "_")
        entry_path = entries[path] || entries["assets/#{filename}"] || entries["assets/#{clean_filename}"]
        next unless entry_path

        # Neither the manifest MIME nor the filename may grant active content
        # an inline type. Keep only allowlisted formats identified by bytes.
        content_type = WorkAssets.safe_content_type(Marcel::MimeType.for(Pathname.new(entry_path)))
        File.open(entry_path, "rb") do |content|
          work.reload.assets.attach(
            io: content,
            filename: filename,
            content_type: content_type,
            identify: false
          )
        end
        blob = work.assets.attachments.last&.blob
        if blob
          digest = WorkAssets.digest(blob)
          expected_digest = asset["sha256"].presence
          if expected_digest.present? && expected_digest != digest
            raise ArgumentError, "Work package asset digest does not match its contents"
          end
          blob.update!(metadata: blob.metadata.merge("elef_sha256" => digest))
        end
        @asset_blobs_by_key[asset["key"].to_s] = blob if blob
        @asset_blobs_by_key[asset["id"].to_s] = blob if blob
      end
      Presentations::FolderSync.sync!(work) if work.presentation?
    end

    def import_release(work, manifest, entries)
      return unless work.presentation?
      release_data = manifest["published_release"]
      return unless release_data

      source = read_entry(entries, "release/source.md")
      revision = if source
        ensure_revision(work, source, reason: "publish")
      else
        work.work_revisions.find_by(source_digest: release_data["source_digest"]) || work.latest_checkpoint
      end
      return unless revision

      settings = release_data["settings"] || {}
      asset_manifest = remap_asset_manifest(release_data["asset_manifest"] || [])
      render_digest = Digest::SHA256.hexdigest(
        [revision.source_digest, release_data["renderer_version"].presence || PresentationRelease::RENDERER_VERSION,
         JSON.generate(settings), JSON.generate(asset_manifest)].join("\0")
      )

      release = PresentationRelease.create!(
        work: work,
        source_revision: revision,
        source_digest: revision.source_digest,
        renderer_version: release_data["renderer_version"].presence || PresentationRelease::RENDERER_VERSION,
        settings: settings,
        asset_manifest: asset_manifest,
        render_digest: render_digest,
        rendered_artifact: read_entry(entries, "release/artifact.html"),
        published_at: release_data["published_at"].presence || Time.current
      )
      work.update_columns(published_release_id: release.id)
    end

    def import_lineage(work, metadata)
      return unless work.presentation?
      lineage = metadata.dig("presentation", "lineage")
      return unless lineage

      parent = find_lineage_parent(lineage)
      origin = if parent && lineage["origin_source_digest"].present?
        parent.work_revisions.find_by(source_digest: lineage["origin_source_digest"])
      elsif parent && lineage["origin_source"].present?
        parent.work_revisions.find_by(source_digest: WorkRevision.digest(lineage["origin_source"]))
      end
      PresentationLineageEdge.create!(
        parent_work: parent,
        child_work: work,
        origin_revision: origin,
        fork_type: PresentationLineageEdge::FORK_TYPES.include?(lineage["fork_type"]) ? lineage["fork_type"] : "inspiration",
        parent_title_snapshot: lineage["parent_title"].presence || lineage["parent_current_title"],
        origin_source_snapshot: lineage["origin_source"]
      )
    end

    def find_lineage_parent(lineage)
      candidates = @workspace.works.where(kind: "presentation")
      origin_digest = lineage["origin_source_digest"].presence
      origin_source = lineage["origin_source"].presence

      candidate = candidates.find_by(id: lineage["parent_work_id"]) if lineage["parent_work_id"].present?
      return candidate if candidate && lineage_matches_parent?(candidate, origin_digest, origin_source)

      titles = [lineage["parent_title"], lineage["parent_current_title"]].compact_blank.uniq
      matching = candidates.where(title: titles).select do |work|
        lineage_matches_parent?(work, origin_digest, origin_source)
      end
      matching.one? ? matching.first : nil
    end

    def lineage_matches_parent?(work, origin_digest, origin_source)
      return work.source == origin_source if origin_digest.blank? && origin_source.present?
      return false if origin_digest.blank?

      work.work_revisions.exists?(source_digest: origin_digest)
    end

    def remap_asset_manifest(asset_manifest)
      Array(asset_manifest).map do |entry|
        asset = entry.to_h.stringify_keys
        blob = @asset_blobs_by_key[asset["key"].to_s] || @asset_blobs_by_key[asset["id"].to_s]
        next asset unless blob

        asset.merge(
          "id" => blob.id,
          "key" => blob.key,
          "filename" => blob.filename.to_s,
          "content_type" => blob.content_type,
          "byte_size" => blob.byte_size,
          "checksum" => blob.checksum
        )
      end.sort_by { |asset| [asset["key"].to_s, asset["filename"].to_s] }
    end

    def ensure_revision(work, source, reason: "import")
      digest = WorkRevision.digest(source)
      return @revisions_by_digest[digest] if @revisions_by_digest&.key?(digest)

      revision = work.work_revisions.find_by(source_digest: digest)
      return revision if revision

      revision = work.work_revisions.create!(
        workspace: @workspace,
        parent_revision: work.latest_checkpoint,
        source: source,
        source_digest: digest,
        reason: WorkRevision::REASONS.include?(reason) ? reason : "import",
        status: "checkpoint",
        metadata: { imported_source: true }
      )
      @revisions_by_digest ||= {}
      @revisions_by_digest[digest] = revision
      revision
    end
  end
end
