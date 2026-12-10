require "set"

module WorkSearchText
  WHITESPACE_PATTERN = /[\u0009-\u000d\u0020\u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000\ufeff]+/.freeze
  SEARCH_HEADING_PATTERN = /\A[\t\n\v\f\r \u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000\ufeff]{0,3}\#{1,6}[\t\n\v\f\r \u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000\ufeff]+/.freeze
  SEARCH_FENCE_PATTERN = /\A[\t\n\v\f\r \u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000\ufeff]{0,3}(`{3,}|~{3,})(.*)\z/.freeze
  SEARCH_WHITESPACE_PATTERN = /[\t\n\v\f\r \u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000\ufeff]/.freeze
  SOURCE_OFFSET_STRIDE = 16_384
  NORMALIZATION_CHUNK_BYTES = 64 * 1024
  MAX_NORMALIZED_SEARCH_BYTES = 64 * 1024 * 1024
  # PostgreSQL tsvector is an optional candidate accelerator. Keep its input
  # far below the vector size ceiling; larger fields still use exact matching
  # and short-gram candidates over the full normalized value.
  MAX_POSTGRES_TSVECTOR_INPUT_BYTES = 64 * 1024
  CASED_PATTERN = /\A(?:\p{Lowercase}|\p{Uppercase})\z/.freeze
  CASE_IGNORABLE_PATTERN = /\A\p{Case_Ignorable}\z/.freeze
  MARK_PATTERN = /\p{M}/.freeze
  ASCII_WHITESPACE_RUN_PATTERN = /[ \t\n\v\f\r]+/.freeze

  module_function

  class OverflowSearchScanner
    Node = Struct.new(:edges, :failure, :outputs)
    ScanState = Struct.new(:state, :normalized_offset, :offsets)

    def initialize(clauses, leading_characters: 70, removed_ranges: [])
      @targets = clauses.map(&:to_s).reject(&:empty?).uniq
      @leading_characters = leading_characters
      ring_size = (@targets.map(&:length).max || 0) + leading_characters + 1
      # Sigma's final and medial outcomes have the same normalized position
      # and source offset. Share this bounded history ring between the two
      # matcher branches so contextual sigma never clones query-sized memory.
      @ring = Array.new(ring_size)
      @scan_states = [ScanState.new(0, 0, {}.freeze)]
      @nodes = [Node.new({}, 0, [])]
      @source_offset = 0
      @source_character_offset = 0
      @pending_utf8 = +"".b
      @nfkd_character_cache = {}
      @pending_space = false
      @pending_sigma_offset = nil
      @has_cased_before = false
      @removed_ranges = Array(removed_ranges).filter_map do |range|
        from, to = case range
        when Hash
          [range[:from] || range["from"], range[:to] || range["to"]]
        when Array
          range
        else
          next
        end
        next unless from && to && to.to_i > from.to_i

        [from.to_i, to.to_i]
      end.sort_by(&:first)
      @removed_range_index = 0
      build_matcher
    end

    def feed_bytes(bytes)
      return if bytes.empty?

      input = @pending_utf8 + bytes.b
      complete_bytes = complete_utf8_prefix(input)
      complete = input.byteslice(0, complete_bytes).to_s.force_encoding(Encoding::UTF_8)
      complete.each_char do |raw_character|
        source_offset = @source_offset
        @source_offset += raw_character.bytesize
        source_character_offset = @source_character_offset
        @source_character_offset += 1
        while (range = @removed_ranges[@removed_range_index]) && range[1] <= source_character_offset
          @removed_range_index += 1
        end
        hidden = if (range = @removed_ranges[@removed_range_index])
          range[0] <= source_character_offset && source_character_offset < range[1]
        else
          false
        end
        next if hidden

        if raw_character.ascii_only?
          normalize_character(raw_character, source_offset, source_character_offset)
        else
          normalized_characters = @nfkd_character_cache[raw_character.ord]
          unless normalized_characters
            decomposed = raw_character.unicode_normalize(:nfkd).each_char.to_a
            if @nfkd_character_cache.length < 4_096
              @nfkd_character_cache[raw_character.ord] = decomposed
            end
            normalized_characters = decomposed
          end
          normalized_characters.each do |character|
            normalize_character(character, source_offset, source_character_offset)
          end
        end
      end
      @pending_utf8 = input.byteslice(complete_bytes..).to_s.b
    end

    def complete?
      @scan_states.all? do |scan_state|
        @targets.all? { |target| scan_state.offsets.key?(target) }
      end
    end

    def finish
      unless @pending_utf8.empty?
        raise ArgumentError, "search source ended inside a UTF-8 character" unless complete?

        # A caller may stop reading a bounded source stream once every target
        # has an exact match. An incomplete trailing character cannot change
        # any already-complete result.
        @pending_utf8.clear
      end

      resolve_pending_sigma(nil, next_is_cased: false)
      @scan_states.first.offsets
    end

    private

    def complete_utf8_prefix(value)
      offset = 0
      while offset < value.bytesize
        first = value.getbyte(offset)
        width = if first < 0x80
          1
        elsif (first & 0xe0) == 0xc0
          2
        elsif (first & 0xf0) == 0xe0
          3
        elsif (first & 0xf8) == 0xf0
          4
        else
          raise ArgumentError, "search source contains invalid UTF-8"
        end
        break if value.bytesize - offset < width

        (1...width).each do |continuation|
          byte = value.getbyte(offset + continuation)
          raise ArgumentError, "search source contains invalid UTF-8" unless (byte & 0xc0) == 0x80
        end
        offset += width
      end
      offset
    end

    def normalize_character(character, source_offset, source_character_offset)
      if character.ascii_only?
        normalize_ascii_character(character, source_offset, source_character_offset)
        return
      end

      return if MARK_PATTERN.match?(character)

      if WHITESPACE_PATTERN.match?(character)
        resolve_pending_sigma(character) unless CASE_IGNORABLE_PATTERN.match?(character)
        @pending_space = @scan_states.first.normalized_offset.positive?
        @has_cased_before = false unless CASE_IGNORABLE_PATTERN.match?(character)
        return
      end

      if @pending_sigma_offset && CASE_IGNORABLE_PATTERN.match?(character)
        if @pending_space
          emit(" ", source_offset, source_character_offset)
          @pending_space = false
        end
        emit(character, source_offset, source_character_offset)
        return
      end
      unless @pending_sigma_offset.nil? || CASE_IGNORABLE_PATTERN.match?(character)
        resolve_pending_sigma(character)
      end
      if @pending_space
        emit(" ", source_offset, source_character_offset)
        @pending_space = false
      end

      if character == "Σ" && @has_cased_before
        @pending_sigma_offset = [source_offset, source_character_offset]
        begin_pending_sigma(source_offset, source_character_offset)
      else
        character.downcase.each_char do |lowercase_character|
          emit(lowercase_character, source_offset, source_character_offset)
        end
      end
      @has_cased_before = CASED_PATTERN.match?(character) unless CASE_IGNORABLE_PATTERN.match?(character)
    end

    def normalize_ascii_character(character, source_byte_offset, source_character_offset)
      byte = character.getbyte(0)
      if (byte >= 9 && byte <= 13) || byte == 32
        resolve_pending_sigma(nil, next_is_cased: false)
        @pending_space = @scan_states.first.normalized_offset.positive?
        @has_cased_before = false
        return
      end

      case_ignorable = CASE_IGNORABLE_PATTERN.match?(character)
      cased = (byte >= 65 && byte <= 90) || (byte >= 97 && byte <= 122)
      if @pending_sigma_offset && case_ignorable
        if @pending_space
          emit(" ", source_byte_offset, source_character_offset)
          @pending_space = false
        end
        emit(character, source_byte_offset, source_character_offset)
        return
      end
      resolve_pending_sigma(nil, next_is_cased: cased) if @pending_sigma_offset && !case_ignorable
      if @pending_space
        emit(" ", source_byte_offset, source_character_offset)
        @pending_space = false
      end

      lowercase_character = byte >= 65 && byte <= 90 ? (byte + 32).chr : character
      emit(lowercase_character, source_byte_offset, source_character_offset)
      @has_cased_before = cased unless case_ignorable
    end

    def resolve_pending_sigma(next_character, next_is_cased: nil)
      return unless @pending_sigma_offset

      next_is_cased = CASED_PATTERN.match?(next_character) if next_is_cased.nil?
      @scan_states = [@scan_states[next_is_cased ? 1 : 0]]
      @pending_sigma_offset = nil
    end

    # Keep both contextual sigma outcomes alive while case-ignorable
    # characters stream past. The two fixed-size matcher states replace the
    # former per-character buffer, which could grow with an arbitrarily long
    # apostrophe/format-character run.
    def begin_pending_sigma(source_byte_offset, source_character_offset)
      base = @scan_states.fetch(0)
      final_sigma = copy_scan_state(base)
      medial_sigma = copy_scan_state(base)
      @scan_states = [final_sigma, medial_sigma]
      ring_index = base.normalized_offset % @ring.length
      @ring[ring_index] = [source_byte_offset, source_character_offset]
      emit_to_state(final_sigma, "ς", @source_offset, source_character_offset + 1)
      emit_to_state(medial_sigma, "σ", @source_offset, source_character_offset + 1)
    end

    def copy_scan_state(scan_state)
      ScanState.new(
        scan_state.state,
        scan_state.normalized_offset,
        scan_state.offsets
      )
    end

    def emit(character, source_byte_offset, source_character_offset)
      normalized_offset = @scan_states.fetch(0).normalized_offset
      @ring[normalized_offset % @ring.length] = [source_byte_offset, source_character_offset]
      source_end_byte = @source_offset
      source_end_character = source_character_offset + 1
      @scan_states.each do |scan_state|
        emit_to_state(scan_state, character, source_end_byte, source_end_character)
      end
    end

    def emit_to_state(scan_state, character, source_end_byte, source_end_character)
      while scan_state.state.positive? && !@nodes[scan_state.state].edges.key?(character)
        scan_state.state = @nodes[scan_state.state].failure
      end
      scan_state.state = @nodes[scan_state.state].edges.fetch(character, 0)
      @nodes[scan_state.state].outputs.each do |target, target_length|
        next if scan_state.offsets.key?(target)

        first = scan_state.normalized_offset - target_length + 1
        context = [first - @leading_characters, 0].max
        match = @ring[first % @ring.length]
        context_offset = @ring[context % @ring.length]
        scan_state.offsets = scan_state.offsets.merge(
          target => [match[0], context_offset[0], match[1], context_offset[1], source_end_byte, source_end_character]
        ).freeze
      end
      scan_state.normalized_offset += 1
    end

    def build_matcher
      @targets.each do |target|
        node_index = 0
        target.each_char do |character|
          next_index = @nodes[node_index].edges[character]
          unless next_index
            next_index = @nodes.length
            @nodes[node_index].edges[character] = next_index
            @nodes << Node.new({}, 0, [])
          end
          node_index = next_index
        end
        @nodes[node_index].outputs << [target, target.length]
      end

      queue = []
      @nodes[0].edges.each_value { |child| queue << child }
      queue_index = 0
      while queue_index < queue.length
        parent = queue[queue_index]
        queue_index += 1
        @nodes[parent].edges.each do |character, child|
          fallback = @nodes[parent].failure
          while fallback.positive? && !@nodes[fallback].edges.key?(character)
            fallback = @nodes[fallback].failure
          end
          @nodes[child].failure = @nodes[fallback].edges.fetch(character, 0)
          @nodes[child].outputs.concat(@nodes[@nodes[child].failure].outputs)
          queue << child
        end
      end
    end
  end

  def normalize(text)
    normalize_with_limit(text, byte_limit: nil).first
  end

  # Yield normalized windows without building a whole expanded copy of a
  # large overflow field. The raw-character overlap preserves boundary
  # expansion; consumers that build normalized grams must also carry their
  # prior normalized character across windows because normalization can erase
  # arbitrarily long runs of combining marks.
  def each_normalized_chunk(value, chunk_bytes: NORMALIZATION_CHUNK_BYTES)
    return enum_for(__method__, value, chunk_bytes:) unless block_given?

    source = value.to_s
    return if source.empty?
    raise ArgumentError, "normalization chunk size must be positive" unless chunk_bytes.positive?

    offset = 0
    while offset < source.bytesize
      chunk_end = [offset + chunk_bytes, source.bytesize].min
      chunk_end = utf8_boundary_before(source, chunk_end) if chunk_end < source.bytesize
      chunk_end = utf8_character_end(source, offset) if chunk_end <= offset
      segment_start = offset.positive? ? utf8_previous_character_start(source, offset) : offset
      segment_end = chunk_end < source.bytesize ? utf8_character_end(source, chunk_end) : chunk_end
      yield normalize(source.byteslice(segment_start, segment_end - segment_start))
      offset = chunk_end
    end
  end

  def utf8_boundary_before(value, offset)
    offset -= 1 while offset.positive? && (value.getbyte(offset) & 0xc0) == 0x80
    offset
  end

  def utf8_previous_character_start(value, offset)
    start = offset - 1
    start -= 1 while start.positive? && (value.getbyte(start) & 0xc0) == 0x80
    start
  end

  def utf8_character_end(value, offset)
    finish = offset + 1
    finish += 1 while finish < value.bytesize && (value.getbyte(finish) & 0xc0) == 0x80
    finish
  end

  # Search fields are disposable derived data. Bound compatibility expansion
  # per field; callers retain the overflow bit and use the authoritative raw
  # value for exact query-time matching.
  def normalize_with_limit(text, byte_limit: MAX_NORMALIZED_SEARCH_BYTES)
    value = text.to_s
    utf8 = if value.encoding == Encoding::UTF_8 && value.valid_encoding?
      value
    else
      value.dup.force_encoding(Encoding::UTF_8).scrub
    end
    if utf8.ascii_only?
      return normalize_ascii_bounded(utf8, byte_limit)
    end

    normalized_chunks = normalize_nfkd_chunks(utf8, byte_limit: byte_limit)
    return byte_limit ? normalized_chunks : [normalized_chunks, false] if normalized_chunks

    result = lowercase_stream(
      nfkd_characters(utf8),
      collapse_whitespace: true,
      strip_marks: true,
      byte_limit: byte_limit
    )
    byte_limit ? result : [result, false]
  end

  def postgres_tsvector_expression(field)
    column = field.to_s
    unless %w[search_title search_aliases search_headings search_content].include?(column)
      raise ArgumentError, "unsupported PostgreSQL search field"
    end

    "CASE WHEN octet_length(#{column}) <= #{MAX_POSTGRES_TSVECTOR_INPUT_BYTES} " \
      "THEN to_tsvector('simple', #{column}) ELSE ''::tsvector END"
  end

  # Search an overflow field in bounded normalization windows. The raw
  # Markdown remains authoritative, so a term after the indexed prefix still
  # matches without retaining the expanded normalized copy.
  def find_normalized_match(source, clause)
    find_normalized_offsets(source, clause)&.first
  end

  def find_normalized_context_offset(source, clause, leading_characters: 70)
    find_normalized_offsets(source, clause, leading_characters: leading_characters)&.last
  end

  def find_normalized_offsets(source, clause, leading_characters: 70)
    offsets = find_normalized_offsets_for_clauses(
      source,
      [clause],
      leading_characters: leading_characters
    )[clause.to_s]
    offsets&.first(2)
  end

  def find_normalized_offsets_for_clauses(source, clauses, leading_characters: 70)
    return {} if clauses.empty?

    scanner = OverflowSearchScanner.new(clauses, leading_characters: leading_characters)
    value = source.to_s
    scanner.feed_bytes(value.b)
    scanner.finish
  end
  def find_normalized_offsets_for_clauses_from_io(io, clauses, leading_characters: 70)
    scanner = OverflowSearchScanner.new(clauses, leading_characters: leading_characters)
    while (chunk = io.read(64 * 1024))
      scanner.feed_bytes(chunk)
    end
    scanner.finish
  end

  def normalize_whitespace(text)
    value = text.to_s
    return collapse_ascii_whitespace(value) if value.ascii_only?

    output = +""
    pending_space = false
    value.each_char do |character|
      if WHITESPACE_PATTERN.match?(character)
        pending_space = !output.empty?
      else
        output << " " if pending_space
        pending_space = false
        output << character
      end
    end
    output
  end

  def whitespace?(character)
    WHITESPACE_PATTERN.match?(character.to_s)
  end

  def lowercase_unicode(text)
    return text.to_s.downcase if text.to_s.ascii_only?

    lowercase_stream(text.each_char, collapse_whitespace: false, strip_marks: false)
  end

  def lowercase_stream(characters, collapse_whitespace:, strip_marks:, byte_limit: nil)
    output = +""
    has_cased_before = false
    pending_sigma_offset = nil
    pending_space = false

    characters.each do |character|
      next if strip_marks && MARK_PATTERN.match?(character)

      if collapse_whitespace && WHITESPACE_PATTERN.match?(character)
        resolve_final_sigma(output, character, pending_sigma_offset)
        pending_sigma_offset = nil unless CASE_IGNORABLE_PATTERN.match?(character)
        has_cased_before = false unless CASE_IGNORABLE_PATTERN.match?(character)
        pending_space = !output.empty?
        next
      end

      if pending_sigma_offset && !CASE_IGNORABLE_PATTERN.match?(character)
        resolve_final_sigma(output, character, pending_sigma_offset)
        pending_sigma_offset = nil
      end
      if pending_space
        output << " "
        pending_space = false
      end

      if character == "Σ" && has_cased_before
        pending_sigma_offset = output.bytesize
        output << "σ"
      else
        output << character.downcase
      end
      unless CASE_IGNORABLE_PATTERN.match?(character)
        has_cased_before = CASED_PATTERN.match?(character)
      end
      if byte_limit && output.bytesize > byte_limit
        return [truncate_utf8(output, byte_limit), true]
      end
    end
    resolve_final_sigma(output, nil, pending_sigma_offset) if pending_sigma_offset
    byte_limit ? [output, false] : output
  end

  def nfkd_characters(text)
    Enumerator.new do |characters|
      each_nfkd_chunk(text) do |chunk|
        chunk.each_char { |character| characters << character }
      end
    end
  end

  # The uncommon contextual Greek sigma case uses the stateful path below.
  # Other Unicode chunks can use Ruby's native bulk transforms and stay fast
  # even when one compatibility character expands to many search characters.
  def normalize_nfkd_chunks(text, byte_limit: nil)
    output = +""
    pending_space = false
    each_nfkd_chunk(text) do |chunk|
      return nil if chunk.include?("Σ")

      collapsed = chunk.gsub(MARK_PATTERN, "").downcase.gsub(WHITESPACE_PATTERN, " ")
      starts_with_space = collapsed.start_with?(" ")
      ends_with_space = collapsed.end_with?(" ")
      content = collapsed.strip
      if content.empty?
        pending_space ||= !output.empty? && (starts_with_space || ends_with_space)
        next
      end

      separator = !output.empty? && (pending_space || starts_with_space) ? " " : ""
      if byte_limit && output.bytesize + separator.bytesize + content.bytesize > byte_limit
        remaining = byte_limit - output.bytesize
        return [output, true] if separator.bytesize > remaining

        output << separator
        output << truncate_utf8(content, byte_limit - output.bytesize)
        return [output, true]
      end
      output << separator
      output << content
      pending_space = ends_with_space
    end
    byte_limit ? [output, false] : output
  end

  def truncate_utf8(value, byte_limit)
    return value if value.bytesize <= byte_limit

    result = value.byteslice(0, byte_limit).to_s
    result = result.byteslice(0, result.bytesize - 1).to_s until result.valid_encoding?
    result
  end

  # NFKD does not compose adjacent characters. Chunking at character
  # boundaries keeps compatibility expansions bounded; subsequent mark
  # removal makes canonical combining-mark reordering across chunks immaterial.
  def each_nfkd_chunk(text)
    return enum_for(__method__, text) unless block_given?

    source_chunk = +""
    text.each_char do |character|
      if !source_chunk.empty? && source_chunk.bytesize + character.bytesize > NORMALIZATION_CHUNK_BYTES
        yield source_chunk.unicode_normalize(:nfkd)
        source_chunk = +""
      end
      source_chunk << character
    end
    yield source_chunk.unicode_normalize(:nfkd) unless source_chunk.empty?
  end

  def resolve_final_sigma(output, next_character, offset)
    return unless offset
    return if next_character && CASE_IGNORABLE_PATTERN.match?(next_character)
    return if next_character && CASED_PATTERN.match?(next_character)

    # Both Greek small sigma forms are two-byte UTF-8 sequences; replace the
    # final byte in place so a long run of marks after Σ needs no side buffer.
    output.setbyte(offset + 1, 0x82)
  end

  def normalize_ascii(value)
    value.downcase.gsub(ASCII_WHITESPACE_RUN_PATTERN, " ").strip
  end

  def normalize_ascii_bounded(value, byte_limit)
    output = +""
    pending_space = false
    value.each_byte do |byte|
      if ascii_whitespace_byte?(byte)
        pending_space = !output.empty?
        next
      end
      if pending_space
        return [output, true] if byte_limit && output.bytesize >= byte_limit

        output << " "
        pending_space = false
      end
      return [output, true] if byte_limit && output.bytesize >= byte_limit

      output << (byte.between?(65, 90) ? byte + 32 : byte)
    end
    [output, false]
  end

  def collapse_ascii_whitespace(value)
    output = String.new(capacity: value.bytesize, encoding: value.encoding)
    pending_space = false
    value.each_byte do |byte|
      if ascii_whitespace_byte?(byte)
        pending_space = !output.empty?
        next
      end
      output << " " if pending_space
      pending_space = false
      output << byte
    end
    output
  end

  def ascii_whitespace_byte?(byte)
    byte == 32 || byte.between?(9, 13)
  end

  # Used when a source exceeds the MiniRacer renderer input limit. This
  # streaming projection keeps search headings complete without constructing
  # an editor structure or copying the full source into a line array.
  def search_headings(source)
    value = source.to_s
    offset = front_matter_body_offset(value)
    fence = nil
    headings = +""
    each_source_line(value, offset) do |line, _byte_offset|
      marker = line.match(SEARCH_FENCE_PATTERN)
      if marker
        run = marker[1].to_s
        rest = marker[2].to_s
        if fence.nil?
          fence = [run[0], run.length]
        elsif run[0] == fence[0] && run.length >= fence[1] &&
            rest.each_char.all? { |character| SEARCH_WHITESPACE_PATTERN.match?(character) }
          fence = nil
        end
      elsif fence.nil? && line.match?(SEARCH_HEADING_PATTERN)
        headings << "\n" unless headings.empty?
        headings << line
      end
    end
    headings
  end

  def front_matter_body_offset(source)
    opening = nil
    each_source_line(source, 0) do |line, _byte_offset, next_offset|
      opening ||= [line, next_offset]
      first_line, body_offset = opening
      first_line = first_line.delete_prefix("\uFEFF")
      return 0 unless strip_search_whitespace_end(first_line) == "---"
      return 0 if body_offset >= source.bytesize && line == first_line

      fields_found = false
      each_source_line(source, body_offset) do |header_line, _header_offset, next_header_offset|
        return fields_found ? next_header_offset : 0 if strip_search_whitespace_end(header_line) == "---"
        fields_found ||= header_line.match?(/\A[A-Za-z_][\w-]*#{SEARCH_WHITESPACE_PATTERN}*:/)
      end
      return 0
    end
    0
  end

  def each_source_line(source, start_offset)
    return enum_for(__method__, source, start_offset) unless block_given?

    bytes = source.b
    cursor = start_offset
    bytesize = bytes.bytesize
    while cursor < bytesize
      line_end = bytes.index(/[\r\n]/n, cursor) || bytesize
      line = source.byteslice(cursor, line_end - cursor).to_s
      next_offset = line_end
      if bytes.getbyte(line_end) == 13 && bytes.getbyte(line_end + 1) == 10
        next_offset += 2
      elsif line_end < bytesize
        next_offset += 1
      end
      yield line, cursor, next_offset
      break if next_offset <= cursor

      cursor = next_offset
    end
  end

  def strip_search_whitespace(value)
    value.to_s.gsub(/\A#{SEARCH_WHITESPACE_PATTERN}+|#{SEARCH_WHITESPACE_PATTERN}+\z/, "")
  end

  def strip_search_whitespace_end(value)
    value.to_s.gsub(/#{SEARCH_WHITESPACE_PATTERN}+\z/, "")
  end

  # Store a coarse mapping from normalized character offsets back to Markdown
  # character offsets. Search only loads one bounded source slice around a hit.
  def source_offsets(source, additional_offsets: [])
    value = source.to_s
    extras = Array(additional_offsets).map(&:to_i).select { |offset| offset >= 0 && offset < value.length }.to_set
    return "[]" if value.bytesize <= SOURCE_OFFSET_STRIDE && extras.empty?

    if value.ascii_only?
      offsets = [[0, 0, false]]
      normalized_count = 0
      pending_space = false
      value.each_byte.with_index do |byte, source_index|
        if source_index.positive? && ((source_index % SOURCE_OFFSET_STRIDE).zero? || extras.include?(source_index))
          offsets << [source_index, normalized_count, pending_space]
        end
        if ascii_whitespace_byte?(byte)
          pending_space = normalized_count.positive?
        else
          normalized_count += 1 if pending_space
          pending_space = false
          normalized_count += 1
        end
      end
      return JSON.generate(offsets)
    end

    # Checkpoints are [source character offset, normalized character offset,
    # pending collapsed whitespace]. The third value matters when a checkpoint
    # falls in a run of whitespace: the separator is counted only when the
    # next non-whitespace character arrives.
    offsets = [[0, 0, false]]
    normalized_count = 0
    pending_space = false
    value.each_char.with_index do |character, source_index|
      if source_index.positive? && ((source_index % SOURCE_OFFSET_STRIDE).zero? || extras.include?(source_index))
        offsets << [source_index, normalized_count, pending_space]
      end
      expanded = character.unicode_normalize(:nfkd).gsub(/\p{M}/, "").downcase
      expanded.each_char do |normalized_character|
        if whitespace?(normalized_character)
          pending_space = normalized_count.positive?
        else
          normalized_count += 1 if pending_space
          pending_space = false
          normalized_count += 1
        end
      end
    end
    JSON.generate(offsets)
  end

  # Map normalized offsets from comment-projected Markdown back to the
  # authoritative source's character offsets. Comment ranges are derived by
  # the shared Markdown parser and expressed in Unicode code points.
  def source_offsets_with_removed_ranges(projected_source, removed_ranges)
    ranges = Array(removed_ranges).filter_map do |range|
      from = range[:from] || range["from"]
      to = range[:to] || range["to"]
      next unless from && to && to.to_i > from.to_i

      [from.to_i, to.to_i]
    end.sort_by(&:first)
    return source_offsets(projected_source) if ranges.empty?

    projected_boundaries = []
    removed_before = 0
    ranges.each do |from, to|
      projected_boundaries << from - removed_before
      removed_before += to - from
    end
    serialized = source_offsets(projected_source, additional_offsets: projected_boundaries)
    return serialized if serialized == "[]"

    removed_before = 0
    range_index = 0
    offsets = JSON.parse(serialized)
    offsets.each do |entry|
      projected_offset = entry[0].to_i
      while (range = ranges[range_index]) && projected_offset >= range[0] - removed_before
        removed_before += range[1] - range[0]
        range_index += 1
      end
      entry[0] = projected_offset + removed_before
    end
    JSON.generate(offsets)
  rescue JSON::ParserError
    "[]"
  end
end
