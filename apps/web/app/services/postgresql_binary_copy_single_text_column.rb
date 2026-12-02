# Decodes one non-null text column from PostgreSQL's binary COPY stream without
# buffering the complete field in Ruby memory.
class PostgresqlBinaryCopySingleTextColumn
  SIGNATURE = "PGCOPY\n\xff\r\n\0".b.freeze
  HEADER_BYTES = SIGNATURE.bytesize + 8

  attr_reader :bytes_written, :row_count

  def initialize
    @buffer = +"".b
    @state = :header
    @remaining = 0
    @bytes_written = 0
    @row_count = 0
  end

  def feed(chunk)
    @buffer << chunk.b
    process { |bytes| yield bytes } if block_given?
    process unless block_given?
  end

  def finish
    process
    raise ArgumentError, "incomplete PostgreSQL binary COPY stream" unless @state == :done && @buffer.empty?

    row_count
  end

  private

  def process
    loop do
      case @state
      when :header
        return if @buffer.bytesize < HEADER_BYTES

        header = consume(HEADER_BYTES)
        raise ArgumentError, "invalid PostgreSQL binary COPY header" unless header.start_with?(SIGNATURE)

        extension_bytes = header.byteslice(SIGNATURE.bytesize + 4, 4).unpack1("N")
        @remaining = extension_bytes
        @state = @remaining.positive? ? :extension : :row_count
      when :extension
        return unless consume_available

        @state = :row_count if @remaining.zero?
      when :row_count
        return if @buffer.bytesize < 2

        count = consume(2).unpack1("s>")
        if count == -1
          @state = :done
          raise ArgumentError, "trailing bytes in PostgreSQL binary COPY stream" unless @buffer.empty?
          return
        end
        raise ArgumentError, "expected one PostgreSQL COPY column" unless count == 1

        @state = :field_length
      when :field_length
        return if @buffer.bytesize < 4

        @remaining = consume(4).unpack1("l>")
        if @remaining == -1
          @row_count += 1
          @state = :row_count
        elsif @remaining.negative?
          raise ArgumentError, "invalid PostgreSQL binary COPY field length"
        elsif @remaining.zero?
          @row_count += 1
          @state = :row_count
        else
          @row_count += 1
          @state = :field
        end
      when :field
        return if @buffer.empty?

        length = [@remaining, @buffer.bytesize].min
        bytes = consume(length)
        yield bytes if block_given?
        @remaining -= length
        @bytes_written += length
        @state = :row_count if @remaining.zero?
      when :done
        raise ArgumentError, "trailing bytes in PostgreSQL binary COPY stream" unless @buffer.empty?
        return
      else
        raise ArgumentError, "unknown PostgreSQL binary COPY state"
      end
    end
  end

  def consume_available
    return false if @buffer.empty?

    length = [@remaining, @buffer.bytesize].min
    consume(length)
    @remaining -= length
    true
  end

  def consume(length)
    value = @buffer.byteslice(0, length).to_s.b
    @buffer = @buffer.byteslice(length..).to_s.b
    value
  end
end
