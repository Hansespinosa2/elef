module DocumentLinks
  class Parser
    Token = Struct.new(:title, :start, :end, keyword_init: true)
    ECMASCRIPT_WHITESPACE_ONLY = /\A[\u0009-\u000d\u0020\u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000\ufeff]*\z/.freeze
    FENCE_PATTERN = /\A {0,3}(`{3,}|~{3,})(.*)\z/.freeze
    BACKTICK = "`".freeze
    OPEN_LINK = "[[".freeze
    CLOSE_LINK = "]]".freeze
    # Keep one line bounded by the largest source that the hosts will scan for
    # search. Normal Markdown lines are far smaller; this allows every source
    # inside that compatibility ceiling to retain its exact link semantics.
    MAX_STREAMING_LINE_BYTES = 256 * 1024 * 1024
    SKIPPED_LINE = Struct.new(:prefix, :character_count, :rest_whitespace, keyword_init: true)

    class << self
      def parse(source)
        source = source.to_s
        parsed = Source::JavascriptRenderer.document_link_tokens(source)
        from_renderer_tokens(source, parsed)
      end

      # The renderer has a strict source-size cap for V8 work. Link indexing
      # still needs to track large Markdown documents, so scan them line by
      # line without building a second full-document representation.
      def parse_streaming(source)
        each_streaming(source).to_a
      end

      def each_streaming(source)
        return enum_for(__method__, source) unless block_given?

        source = source.to_s
        each_streaming_lines(source.each_line) { |token| yield token }
      end

      # Scans byte chunks from a database or file stream without assembling
      # the complete Markdown source. Regular lines retain the exact parser
      # behavior; an isolated pathological line is capped so it cannot make a
      # single legacy Work consume unbounded Ruby memory.
      def each_streaming_chunks(chunks)
        return enum_for(__method__, chunks) unless block_given?

        complete = true
        lines = Enumerator.new do |output|
          pending = +"".b
          skipped = false
          skipped_prefix = ""
          skipped_characters = 0
          skipped_rest_whitespace = false

          emit_segment = lambda do |segment, newline|
            if skipped
              skipped_characters += utf8_character_count(segment)
              if skipped_rest_whitespace && !whitespace_chunk?(segment)
                skipped_rest_whitespace = false
              end
            else
              pending << segment
              if pending.bytesize > MAX_STREAMING_LINE_BYTES
                complete = false
                skipped = true
                skipped_characters = utf8_character_count(pending)
                skipped_prefix = pending.byteslice(0, 256).to_s.force_encoding(Encoding::UTF_8).scrub
                marker = FENCE_PATTERN.match(skipped_prefix)
                skipped_rest_whitespace = marker && marker[2].match?(ECMASCRIPT_WHITESPACE_ONLY)
                pending.clear
              end
            end

            return unless newline

            if skipped
              output << SKIPPED_LINE.new(
                prefix: skipped_prefix,
                character_count: skipped_characters + 1,
                rest_whitespace: skipped_rest_whitespace
              )
            elsif pending.empty?
              output << "\n"
            else
              output << (pending.force_encoding(Encoding::UTF_8) << "\n")
            end
            pending = +"".b
            skipped = false
            skipped_prefix = ""
            skipped_characters = 0
            skipped_rest_whitespace = false
          end

          chunks.each do |chunk|
            remaining = chunk.to_s.b
            until remaining.empty?
              newline = remaining.index("\n")
              if newline
                segment = remaining.byteslice(0, newline).to_s
                remaining = remaining.byteslice(newline + 1..).to_s
                emit_segment.call(segment, true)
              else
                emit_segment.call(remaining, false)
                remaining = "".b
              end
            end
          end

          if skipped
            output << SKIPPED_LINE.new(
              prefix: skipped_prefix,
              character_count: skipped_characters,
              rest_whitespace: skipped_rest_whitespace
            )
          elsif !pending.empty?
            output << pending.force_encoding(Encoding::UTF_8)
          end
        end
        each_streaming_lines(lines) { |token| yield token }
        complete
      end

      def each_streaming_lines(lines)
        return enum_for(__method__, lines) unless block_given?

        fence = nil
        source_offset = 0

        lines.each do |raw_line|
          if raw_line.is_a?(SKIPPED_LINE)
            marker = FENCE_PATTERN.match(raw_line.prefix)
            if marker
              run = marker[1]
              if fence.nil?
                fence = [run[0], run.length]
              elsif run[0] == fence[0] && run.length >= fence[1] && raw_line.rest_whitespace
                fence = nil
              end
            end
            source_offset += raw_line.character_count
            next
          end

          line = raw_line.delete_suffix("\n")
          line = line.delete_suffix("\r")
          marker = FENCE_PATTERN.match(line)
          if marker
            run = marker[1]
            rest = marker[2]
            if fence.nil?
              fence = [run[0], run.length]
            elsif run[0] == fence[0] && run.length >= fence[1] && rest.match?(ECMASCRIPT_WHITESPACE_ONLY)
              fence = nil
            end
          elsif fence.nil? && !line.start_with?("    ") && !line.start_with?("\t")
            byte_cursor = 0
            character_cursor = 0
            each_non_code_segment(line) do |segment_start, segment_end|
              next if segment_end - segment_start < 5
              character_cursor += character_count_between(line, byte_cursor, segment_start)
              cursor = segment_start
              cursor_character = character_cursor
              close = line.byteindex(CLOSE_LINK, cursor)
              while cursor + 1 < segment_end
                start = line.byteindex(OPEN_LINK, cursor)
                break unless start && start + 1 < segment_end
                start_character = cursor_character + character_count_between(line, cursor, start)
                if (line.getbyte(start + 2) == 91) || (start.positive? && line.getbyte(start - 1) == 91)
                  cursor = start + 2
                  cursor_character = start_character + 2
                  next
                end

                while close && close < start + 2
                  close = line.byteindex(CLOSE_LINK, close + 2)
                end
                break unless close && close + 2 <= segment_end

                title = line.byteslice((start + 2)...close)
                finish = close + 2
                unless title.match?(/[\]\r\n`]/) || title.empty? || escaped?(line, start)
                  title_characters = character_count_between(line, start + 2, close)
                  finish_character = start_character + 2 + title_characters + 2
                  yield Token.new(
                    title: title,
                    start: source_offset + start_character,
                    end: source_offset + finish_character
                  )
                else
                  finish_character = start_character + 2 + character_count_between(line, start + 2, close) + 2
                end
                cursor = finish
                cursor_character = finish_character
              end
              character_cursor += character_count_between(line, segment_start, segment_end)
              byte_cursor = segment_end
            end
          end
          source_offset += raw_line.length
        end

        nil
      end

      def target_token(title)
        title.to_s.split("|", 2).first.to_s
      end

      def from_renderer_tokens(source, parsed)
        source = source.to_s
        offsets = ruby_character_offsets(source, parsed.flat_map { |token| [token[:start], token[:end]] })
        parsed.map do |token|
          Token.new(title: token[:title], start: offsets.fetch(token[:start]), end: offsets.fetch(token[:end]))
        end
      end

      def linkable_title?(title)
        Source::JavascriptRenderer.linkable_document_titles([title]).any?
      end

      def replace(source)
        source = source.to_s
        tokens = parse(source)
        return source if tokens.empty?

        result = String.new
        cursor = 0
        tokens.each do |token|
          result << source[cursor...token.start]
          result << yield(token)
          cursor = token.end
        end
        result << source[cursor..]
      end

      def rewrite(source, old_title, new_title)
        replace(source) do |token|
          token.title == old_title ? "[[#{new_title}]]" : "[[#{token.title}]]"
        end
      end

      private

      def ruby_character_offsets(source, javascript_offsets)
        requested = javascript_offsets.uniq.sort
        positions = {}
        target = 0
        utf16_offset = 0
        character_offset = 0

        source.each_char do |character|
          while requested[target] == utf16_offset
            positions[requested[target]] = character_offset
            target += 1
          end
          utf16_offset += character.ord > 0xFFFF ? 2 : 1
          character_offset += 1
        end

        while target < requested.length
          positions[requested[target]] = character_offset
          target += 1
        end

        positions
      end

      def escaped?(line, position)
        cursor = position - 1
        backslashes = 0
        while cursor >= 0 && line.getbyte(cursor) == 92
          backslashes += 1
          cursor -= 1
        end
        backslashes.odd?
      end

      def each_non_code_segment(line)
        run_counts = Hash.new(0)
        cursor = 0
        while cursor < line.bytesize
          start = line.byteindex(BACKTICK, cursor)
          break unless start
          finish = backtick_run_end(line, start)
          run_counts[finish - start] += 1
          cursor = finish
        end

        segment_start = 0
        cursor = 0
        while cursor < line.bytesize
          start = line.byteindex(BACKTICK, cursor)
          break unless start
          finish = backtick_run_end(line, start)
          length = finish - start
          if run_counts[length] > 1
            scan = finish
            closing_start = nil
            closing_end = nil
            while scan < line.bytesize
              candidate = line.byteindex(BACKTICK, scan)
              break unless candidate
              candidate_end = backtick_run_end(line, candidate)
              if candidate_end - candidate == length
                closing_start = candidate
                closing_end = candidate_end
                break
              end
              scan = candidate_end
            end

            if closing_start && closing_end
              run_counts[length] -= 1
              consumed = finish
              while consumed < closing_end
                swallowed_start = line.byteindex(BACKTICK, consumed)
                break unless swallowed_start
                swallowed_end = backtick_run_end(line, swallowed_start)
                run_counts[swallowed_end - swallowed_start] -= 1
                consumed = swallowed_end
              end
              yield segment_start, start if start > segment_start
              segment_start = closing_end
              cursor = closing_end
            else
              run_counts[length] -= 1
              cursor = finish
            end
          else
            run_counts[length] -= 1
            cursor = finish
          end
        end
        yield segment_start, line.bytesize if segment_start < line.bytesize
      end

      def backtick_run_end(line, start)
        finish = start
        finish += 1 while line.getbyte(finish) == 96
        finish
      end

      def character_count_between(line, byte_start, byte_end)
        characters = 0
        byte = byte_start
        while byte < byte_end
          characters += 1 unless (line.getbyte(byte) & 0b1100_0000) == 0b1000_0000
          byte += 1
        end
        characters
      end

      def utf8_character_count(bytes)
        bytes.each_byte.count { |byte| (byte & 0b1100_0000) != 0b1000_0000 }
      end

      def whitespace_chunk?(bytes)
        bytes.dup.force_encoding(Encoding::UTF_8).scrub.match?(ECMASCRIPT_WHITESPACE_ONLY)
      end
    end
  end
end
