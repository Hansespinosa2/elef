require "json"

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
      slides = structure[:slides].map.with_index do |slide, index|
        blocks = slide[:blocks].map { |block| build_block(block) }
        markdown = blocks.map(&:markdown).join("\n\n")
        static_python_fence_lines = []
        line_offset = 0
        blocks.each do |block|
          static_python_fence_lines.concat(block.static_python_fence_lines.map { |line| line + line_offset })
          line_offset += block.markdown.to_s.scan(/\r\n|\r|\n/).length + 2
        end
        Slide.new(
          id: "#{source_name}-#{index + 1}",
          index: index,
          markdown: markdown,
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
      Parsed.new(
        source_name: source_name,
        mode: mode,
        theme: structure[:style][:theme],
        typography: structure[:style][:typography],
        margin_settings: MarginSettings.new(**structure[:marginSettings].slice(:section, :subsection, :footnote, :slide_count)),
        slides: slides,
        warnings: structure[:warnings]
      )
    end

    def theme_from_source(source)
      Source::JavascriptRenderer.read_style(source.to_s)[:theme]
    end

    def typography_from_source(source)
      Source::JavascriptRenderer.read_style(source.to_s)[:typography]
    end

    def style_overrides(source)
      Source::JavascriptRenderer.style_overrides(source.to_s)
    end

    def with_front_matter_value(source, key, value)
      Source::JavascriptRenderer.with_front_matter_value(source.to_s, key.to_s, value)
    end

    def portable_document_link_metadata(source)
      metadata = Source::JavascriptRenderer.portable_document_link_metadata(source.to_s)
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
      Source::JavascriptRenderer.first_heading(source.to_s)
    end

    def front_matter_has_key?(source, key)
      Source::JavascriptRenderer.front_matter_has_key?(source.to_s, key.to_s)
    end

    def replace_first_h1(source, title)
      Source::JavascriptRenderer.replace_first_heading(source.to_s, title.to_s)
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
