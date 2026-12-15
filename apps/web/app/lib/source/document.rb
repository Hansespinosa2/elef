require "json"
require "strscan"

module Source
  module Document
    PORTABLE_DOCUMENT_KEY = "elef_document_key".freeze
    PORTABLE_DOCUMENT_ALIASES = "elef_aliases".freeze
    Position = Data.define(:horizontal, :vertical, :vertical_explicit)
    Block = Data.define(:markdown, :position, :art, :reveal_event, :static_python_fence_lines)
    Slide = Data.define(:id, :index, :markdown, :layout, :blocks, :title, :regions, :section, :subsection, :footnote, :warnings, :art_diagnostics, :static_python_fence_lines) do
      def reveal_event_count
        blocks.filter_map(&:reveal_event).uniq.length
      end
    end
    Region = Data.define(:blocks)
    MarginSettings = Data.define(:section, :subsection, :footnote, :slide_count)
    Parsed = Data.define(:source_name, :mode, :theme, :typography, :margin_settings, :slides, :warnings)
    SourceLine = Data.define(:start, :end_pos, :text, :ending)
    FrontMatter = Data.define(:lines, :closing_line, :body_start, :eol)
    FRONT_MATTER_PREFIX_BYTES = 64 * 1024
    ECMASCRIPT_WHITESPACE_CLASS = "\\t\\v\\f \\u00a0\\u1680\\u2000-\\u200a\\u2028\\u2029\\u202f\\u205f\\u3000\\ufeff".freeze
    ECMASCRIPT_WHITESPACE = Regexp.new("[#{ECMASCRIPT_WHITESPACE_CLASS}]").freeze

    module_function

    # All Work syntax (slides, blocks, directives, front matter, links) is
    # interpreted once by @elef/work-model through the shared renderer bundle.
    # This module keeps the Rails-facing signatures and data structs, mapping
    # JavaScript structures back onto them.
    def parse(source, source_name: "Untitled presentation", mode: :presentation)
      raise ArgumentError, "The selected file did not contain readable text." unless source.is_a?(String)

      mode = mode.to_sym
      raise ArgumentError, "Unsupported document mode" unless %i[presentation document].include?(mode)

      structure = Source::JavascriptRenderer.work_structure(source, source_name: source_name, mode: mode)
      slides = structure[:slides].map.with_index { |slide, index| slide_from_structure(slide, source_name:, index:) }
      Parsed.new(
        source_name: source_name,
        mode: mode,
        theme: structure[:style][:theme],
        typography: structure[:style][:typography],
        margin_settings: margin_settings_from_structure(structure[:marginSettings]),
        slides: slides,
        warnings: structure[:warnings]
      )
    end

    def slide_from_structure(slide, source_name:, index: 0)
      blocks = Array(slide[:blocks]).map { |block| build_block(block) }
      static_python_fence_lines = []
      line_offset = 0
      blocks.each do |block|
        static_python_fence_lines.concat(block.static_python_fence_lines.map { |line| line + line_offset })
        line_offset += block.markdown.to_s.scan(/\r\n|\r|\n/).length + 2
      end
      Slide.new(
        id: "#{source_name}-#{index + 1}",
        index: index,
        markdown: blocks.map(&:markdown).join("\n\n"),
        layout: slide[:layout],
        blocks: blocks,
        title: slide[:title],
        regions: map_regions(slide[:regions], blocks, layout: slide[:layout]),
        section: slide[:section],
        subsection: slide[:subsection],
        footnote: slide[:footnote],
        warnings: slide[:warnings],
        art_diagnostics: slide[:art_diagnostics] || [],
        static_python_fence_lines: static_python_fence_lines
      )
    end

    def margin_settings_from_structure(settings)
      MarginSettings.new(**settings.slice(:section, :subsection, :footnote, :slide_count))
    end

    def theme_from_source(source)
      Source::JavascriptRenderer.read_style(renderer_metadata_source(source))[:theme]
    end

    def typography_from_source(source)
      Source::JavascriptRenderer.read_style(renderer_metadata_source(source))[:typography]
    end

    def style_overrides(source)
      Source::JavascriptRenderer.style_overrides(renderer_metadata_source(source))
    end

    def with_front_matter_value(source, key, value)
      text = source.to_s
      return Source::JavascriptRenderer.with_front_matter_value(text, key.to_s, value) if within_renderer_limit?(text)

      body_start, eol = large_source_front_matter(text)
      header = body_start.positive? ? text[0...body_start] : ""
      if header.bytesize <= FRONT_MATTER_PREFIX_BYTES
        body = body_start.positive? ? text[body_start..].to_s : text
        updated_header = Source::JavascriptRenderer.with_front_matter_value(header, key.to_s, value)
        return updated_header + body
      end

      ruby_with_front_matter_value(text, key.to_s, value, body_start, eol)
    end

    def portable_document_link_metadata(source)
      text = source.to_s
      return ruby_portable_document_link_metadata(text) unless within_renderer_limit?(text)

      metadata = Source::JavascriptRenderer.portable_document_link_metadata(text)
      { document_key: metadata[:documentKey], aliases: metadata[:aliases] }
    end

    def with_portable_document_link_metadata(source, document_key:, aliases:)
      normalized_key = document_key.to_s.presence
      normalized_aliases = Array(aliases).filter_map { |value| value.to_s.strip.presence }.uniq
      updated = with_front_matter_value(
        source.to_s,
        PORTABLE_DOCUMENT_KEY,
        normalized_key && JSON.generate(normalized_key)
      )
      with_front_matter_value(
        updated,
        PORTABLE_DOCUMENT_ALIASES,
        normalized_aliases.empty? ? nil : JSON.generate(normalized_aliases)
      )
    end

    def extract_first_h1(source)
      text = source.to_s
      return Source::JavascriptRenderer.first_heading(text) if within_renderer_limit?(text)

      body_start, = large_source_front_matter(text)
      fence = nil
      offset = 0
      each_source_line(text) do |raw_line|
        line_start = offset
        offset += raw_line.length
        next if line_start < body_start

        line = raw_line.delete_suffix("\n").delete_suffix("\r")
        marker = line.match(/\A[#{ECMASCRIPT_WHITESPACE_CLASS}]{0,3}(`{3,}|~{3,})(.*)\z/)
        if marker
          run, rest = marker.captures
          if fence.nil?
            fence = [run[0], run.length]
          elsif run[0] == fence[0] && run.length >= fence[1] && ecmascript_trim(rest).empty?
            fence = nil
          end
          next
        end
        next if fence

        heading = line.match(/\A[#{ECMASCRIPT_WHITESPACE_CLASS}]{0,3}#(?!#)[#{ECMASCRIPT_WHITESPACE_CLASS}]+(.+?)[#{ECMASCRIPT_WHITESPACE_CLASS}]*#*[#{ECMASCRIPT_WHITESPACE_CLASS}]*\z/)
        return ecmascript_trim(heading[1]) if heading
      end
      nil
    end

    def front_matter_has_key?(source, key)
      Source::JavascriptRenderer.front_matter_has_key?(renderer_metadata_source(source), key.to_s)
    end

    def replace_first_h1(source, title)
      text = source.to_s
      return Source::JavascriptRenderer.replace_first_heading(text, title.to_s) if within_renderer_limit?(text)

      body_start, front_eol = large_source_front_matter(text)
      normalized_title = ecmascript_trim(title.to_s.gsub(/[\r\n]/, " ").gsub(ECMASCRIPT_WHITESPACE, " ").gsub(/ +/, " "))
      fence = nil
      offset = 0
      each_source_line(text) do |raw_line|
        line_start = offset
        offset += raw_line.length
        next if line_start < body_start

        line = raw_line.delete_suffix("\n").delete_suffix("\r")
        marker = line.match(/\A[#{ECMASCRIPT_WHITESPACE_CLASS}]{0,3}(`{3,}|~{3,})(.*)\z/)
        if marker
          run, rest = marker.captures
          if fence.nil?
            fence = [run[0], run.length]
          elsif run[0] == fence[0] && run.length >= fence[1] && ecmascript_trim(rest).empty?
            fence = nil
          end
          next
        end
        next if fence

        heading = line.match(/\A([#{ECMASCRIPT_WHITESPACE_CLASS}]{0,3}#)(?:[#{ECMASCRIPT_WHITESPACE_CLASS}]+|\z)/)
        next unless heading

        ending = raw_line[line.length..].to_s
        return text[0...line_start] + "#{heading[1]} #{normalized_title}#{ending}" + text[offset..].to_s
      end
      body = text[body_start..].to_s
      prefix = text[0...body_start]
      eol = front_eol || (text.include?("\r\n") ? "\r\n" : text.include?("\r") ? "\r" : "\n")
      separator = ecmascript_trim(body).empty? ? "" : eol + eol
      "#{prefix}# #{normalized_title}#{separator}#{body}"
    end

    def within_renderer_limit?(source)
      source.to_s.bytesize <= Source::JavascriptRenderer::MAX_RENDER_BYTES
    end

    def renderer_metadata_source(source)
      text = source.to_s
      return text if within_renderer_limit?(text)
      return "" unless text.start_with?("---", "\uFEFF---")

      lines = each_source_line(text)
      opening = lines.next
      opening_text = opening.delete_suffix("\n").delete_suffix("\r").sub(/\A\uFEFF/, "")
      return "" unless ecmascript_trim_end(opening_text) == "---"

      header = +opening
      max_bytes = Source::JavascriptRenderer::MAX_RENDER_BYTES
      return "" if header.bytesize > max_bytes
      loop do
        begin
          line = lines.next
        rescue StopIteration
          break
        end
        header << line
        return "" if header.bytesize > max_bytes
        line_text = line.delete_suffix("\n").delete_suffix("\r")
        return header if ecmascript_trim_end(line_text) == "---"
      end
      ""
    end

    def ruby_portable_document_link_metadata(source)
      ruby_portable_document_link_metadata_from_lines(each_source_line(source))
    end

    def portable_document_link_metadata_from_chunks(chunks)
      ruby_portable_document_link_metadata_from_lines(
        each_source_line_from_chunks(chunks),
        drain_after_close: true
      )
    end

    def ruby_portable_document_link_metadata_from_lines(lines, drain_after_close: false)
      values = {}
      first_line = true
      closed = false
      lines.each do |raw_line|
        line = raw_line.delete_suffix("\n").delete_suffix("\r")
        if first_line
          first_line = false
          unless ecmascript_trim_end(line.delete_prefix("\uFEFF")) == "---"
            return { document_key: nil, aliases: [] } unless drain_after_close

            next :stop
          end

          next
        end
        if ecmascript_trim_end(line) == "---"
          closed = true
          next :stop if drain_after_close

          break
        end
        next if closed

        match = line.match(/\A(elef_document_key|elef_aliases)[\t\v\f \u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000\ufeff]*:[\t\v\f \u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000\ufeff]*(.*)\z/)
        values[match[1]] ||= ecmascript_trim(match[2]) if match
      end
      return { document_key: nil, aliases: [] } unless closed

      document_key = begin
        value = JSON.parse(values["elef_document_key"].presence || "null")
        value if value.is_a?(String) && ecmascript_trim(value).present?
      rescue JSON::ParserError, TypeError
        nil
      end
      aliases = begin
        value = JSON.parse(values["elef_aliases"].presence || "null")
        if value.is_a?(Array)
          value.filter_map do |entry|
            next unless entry.is_a?(String) && ecmascript_trim(entry).present?

            ecmascript_trim(entry)
          end.uniq
        else
          []
        end
      rescue JSON::ParserError, TypeError
        []
      end
      { document_key:, aliases: }
    end

    def each_source_line_from_chunks(chunks)
      return enum_for(__method__, chunks) unless block_given?

      pending = +"".b
      discard = false
      pending_carriage_return = false
      oversized_line = false
      line_limit = DocumentLinks::Parser::MAX_STREAMING_LINE_BYTES
      append_bytes = lambda do |bytes|
        next if oversized_line || bytes.empty?

        if pending.bytesize + bytes.bytesize > line_limit
          pending.clear
          oversized_line = true
        else
          pending << bytes
        end
      end
      emit_line = lambda do
        unless discard
          line = if oversized_line
            "".b
          else
            pending.byteslice(0, pending.bytesize)
          end.force_encoding(Encoding::UTF_8)
          discard = yield(line) == :stop
        end
        pending.clear
        oversized_line = false
      end

      chunks.each do |chunk|
        next if discard

        bytes = chunk.to_s.b
        offset = 0
        if pending_carriage_return
          if bytes.getbyte(0) == 10
            offset = 1
          end
          pending_carriage_return = false
          emit_line.call
          next if discard
        end

        while offset < bytes.bytesize
          ending_start = bytes.index(/[\r\n]/n, offset)
          unless ending_start
            append_bytes.call(bytes.byteslice(offset..).to_s.b)
            break
          end

          append_bytes.call(bytes.byteslice(offset, ending_start - offset).to_s.b)
          if bytes.getbyte(ending_start) == 13 && ending_start + 1 == bytes.bytesize
            pending_carriage_return = true
            break
          end

          ending_length = if bytes.getbyte(ending_start) == 13 && bytes.getbyte(ending_start + 1) == 10
            2
          else
            1
          end
          offset = ending_start + ending_length
          emit_line.call
          break if discard
        end
      end

      unless discard
        if pending_carriage_return
          emit_line.call
        elsif oversized_line
          emit_line.call
        elsif !pending.empty?
          yield pending.force_encoding(Encoding::UTF_8)
        end
      end
    end

    def large_source_front_matter(source)
      return [0, nil] unless source.start_with?("---", "\uFEFF---")

      lines = each_source_line(source)
      opening = lines.next
      opening_text = opening.delete_suffix("\n").delete_suffix("\r").sub(/\A\uFEFF/, "")
      return [0, nil] unless ecmascript_trim_end(opening_text) == "---"

      offset = opening.length
      eol = opening[/ (\r\n|\n|\r) \z/x, 1]
      has_metadata = false
      loop do
        begin
          line = lines.next
        rescue StopIteration
          break
        end
        line_text = line.delete_suffix("\n").delete_suffix("\r")
        offset += line.length
        if ecmascript_trim_end(line_text) == "---"
          return has_metadata ? [offset, eol] : [0, nil]
        end
        has_metadata ||= line_text.match?(/\A[A-Za-z_][\w-]*\s*:/)
      end
      [0, nil]
    end

    def ecmascript_trim_end(value)
      value.to_s.sub(/[#{ECMASCRIPT_WHITESPACE_CLASS}]+\z/, "")
    end

    # Ruby's default each_line only recognizes LF. Work sources may use LF,
    # CRLF, or bare CR, so oversized-source fallbacks share this iterator to
    # preserve the original terminator and offset for each line.
    def each_source_line(source)
      return enum_for(__method__, source) unless block_given?

      scanner = StringScanner.new(source.to_s)
      line_pattern = /[^\r\n]*(?:\r\n|\r|\n)|[^\r\n]+/
      until scanner.eos?
        line = scanner.scan(line_pattern)
        raise "source line scanner stopped before end of input" unless line

        yield line
      end
    end

    def ecmascript_trim(value)
      ecmascript_trim_end(value.to_s.sub(/\A[#{ECMASCRIPT_WHITESPACE_CLASS}]+/, ""))
    end

    def ruby_with_front_matter_value(source, key, value, body_start, eol)
      remove = value.nil?
      unless body_start.positive?
        return source if remove

        ending = source.include?("\r\n") ? "\r\n" : source.include?("\r") ? "\r" : "\n"
        return "---#{ending}#{key}: #{value}#{ending}---#{ending}#{source}"
      end

      header = source[0...body_start]
      ending = eol || (source.include?("\r\n") ? "\r\n" : source.include?("\r") ? "\r" : "\n")
      matching = nil
      line_start = 0
      each_source_line(header) do |line|
        line_text = line.delete_suffix("\n").delete_suffix("\r")
        if line_start.positive? && line_text.match?(/\A\s*#{Regexp.escape(key)}\s*:/)
          matching = [line_start, line_start + line.length, line]
          break
        end
        line_start += line.length
      end

      if matching
        start, finish, line = matching
        if remove && each_source_line(header).count == 3
          return source[body_start..].to_s.sub(/\A\r?\n/, "")
        end
        line_ending = line[/ (\r\n|\n|\r) \z/x, 1].to_s
        replacement = remove ? "" : "#{key}: #{value}#{line_ending}"
        return source[0...start] + replacement + source[finish..].to_s
      end
      return source if remove

      closing_start = header.rindex("---") || body_start
      source[0...closing_start] + "#{key}: #{value}#{ending}" + source[closing_start..].to_s
    end

    def normalize_folder_name(title, fallback: "Untitled presentation")
      value = (title.presence || fallback).unicode_normalize(:nfkc)
      value = value.gsub(/[<>:"\/\\|?*\u0000-\u001f]/, " ").gsub(/\s+/, " ").gsub(/[. ]+\z/, "").strip
      return fallback if value.blank? || [".", ".."].include?(value)

      value[0, 120]
    end

    def slide_source_ranges(source)
      normalized = source.to_s
      map = Source::JavascriptRenderer.editor_map(normalized, source_name: "ranges", mode: :presentation)
      utf16 = normalized.encode("UTF-16LE")
      map[:slides].map.with_index do |slide, index|
        range = slide[:source_range]
        delimiter = slide[:delimiter_range]
        {
          index: index,
          start: char_offset(utf16, range[:start]),
          end: char_offset(utf16, range[:end]),
          delimiter_start: delimiter && char_offset(utf16, delimiter[:start]),
          delimiter_end: delimiter && char_offset(utf16, delimiter[:end])
        }
      end
    end

    # Build the short-lived source projection used by the visual editor. The
    # shared JavaScript parser maps back into the original source so visual
    # edits can replace the smallest possible range. JavaScript and CodeMirror
    # both use UTF-16 offsets.
    def editor_map(source, source_name: "Untitled presentation", mode: :presentation)
      Source::JavascriptRenderer.editor_map(source, source_name: source_name, mode: mode)
    end

    def normalize_theme_value(value)
      Source::JavascriptRenderer.normalize_theme_value(value.to_s)
    end

    def normalize_typography_value(value)
      Source::JavascriptRenderer.normalize_typography_value(value.to_s)
    end

    def position_from(position)
      return nil unless position

      Position.new(
        horizontal: position[:horizontal],
        vertical: position[:vertical],
        vertical_explicit: position[:vertical_explicit]
      )
    end

    def build_block(block)
      Block.new(
        markdown: block[:markdown],
        position: position_from(block[:position]),
        art: block[:art],
        reveal_event: block[:reveal_event],
        static_python_fence_lines: Array(block[:static_python_fence_lines])
      )
    end

    # Regions share block instances with their slide (identity the slide
    # partials rely on to resolve editor mappings). The shared parser
    # emits regions as ordered runs over the slide blocks — column
    # layouts skip the title block — so pair them with a cursor walk and
    # verify each pairing by value before reusing the instance.
    def map_regions(region_hashes, blocks, layout:)
      cursor = %w[two-column three-column].include?(layout) ? 1 : 0
      Array(region_hashes).map do |region|
        Region.new(blocks: Array(region).map do |hash|
          candidate = blocks[cursor]
          cursor += 1
          candidate && block_matches?(candidate, hash) ? candidate : build_block(hash)
        end)
      end
    end

    def block_matches?(block, hash)
      block.markdown == hash[:markdown] &&
        block.position == position_from(hash[:position]) &&
        block.art == hash[:art] &&
        block.reveal_event == hash[:reveal_event] &&
        block.static_python_fence_lines == Array(hash[:static_python_fence_lines])
    end

    # Slide-position grouping for server-rendered slides. The grouping
    # itself is computed once by @elef/work-model; this maps the result
    # onto the shapes the slide partials expect.
    def position_layout(blocks)
      payload = Array(blocks).map do |block|
        position = block.position
        { position: position && { horizontal: position.horizontal, vertical: position.vertical } }
      end
      layout = Source::JavascriptRenderer.slide_position_layout(payload)
      {
        entries: layout[:entries].map do |entry|
          {
            type: entry[:type].to_sym,
            start: entry[:start],
            end: entry[:end],
            flush_bottom: entry[:flushBottom]
          }
        end,
        verticals: layout[:verticals]
      }
    end

    # JavaScript string offsets are UTF-16 code units; Ruby slices characters.
    # Convert each shared-parser offset back to a character offset.
    def char_offset(utf16_source, utf16_offset)
      return 0 if utf16_offset.zero?

      utf16_source.byteslice(0, utf16_offset * 2).encode("UTF-8").length
    end
  end
end
