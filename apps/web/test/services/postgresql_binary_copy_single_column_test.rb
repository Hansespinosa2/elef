require "test_helper"

class PostgreSQLBinaryCopySingleColumnTest < ActiveSupport::TestCase
  test "decodes a streamed text field across arbitrary protocol chunk boundaries" do
    source = "alpha😀beta".b
    stream = PostgresqlBinaryCopySingleColumn::SIGNATURE + [0, 0].pack("NN") +
      [1].pack("s>") + [source.bytesize].pack("l>") + source + [-1].pack("s>")
    decoder = PostgresqlBinaryCopySingleColumn.new
    decoded = +"".b

    stream.bytes.each_slice(3) do |bytes|
      decoder.feed(bytes.pack("C*")) { |chunk| decoded << chunk }
    end

    assert_equal 1, decoder.finish
    assert_equal source, decoded
    assert_equal source.bytesize, decoder.bytes_written
  end

  test "decodes bounded source chunks from successive single-column rows" do
    source_chunks = ["first chunk".b, "second chunk".b]
    stream = PostgresqlBinaryCopySingleColumn::SIGNATURE + [0, 0].pack("NN") +
      source_chunks.map do |source|
        [1].pack("s>") + [source.bytesize].pack("l>") + source
      end.join + [-1].pack("s>")
    decoder = PostgresqlBinaryCopySingleColumn.new
    decoded = +"".b

    stream.bytes.each_slice(7) do |bytes|
      decoder.feed(bytes.pack("C*")) { |chunk| decoded << chunk }
    end

    assert_equal 2, decoder.finish
    assert_equal source_chunks.join, decoded
    assert_equal source_chunks.sum(&:bytesize), decoder.bytes_written
  end

  test "reports binary COPY row boundaries around arbitrarily split payloads" do
    source_chunks = ["first chunk".b, "second chunk".b]
    stream = PostgresqlBinaryCopySingleColumn::SIGNATURE + [0, 0].pack("NN") +
      source_chunks.map do |source|
        [1].pack("s>") + [source.bytesize].pack("l>") + source
      end.join + [-1].pack("s>")
    decoder = PostgresqlBinaryCopySingleColumn.new
    events = []

    stream.bytes.each_slice(5) do |bytes|
      decoder.feed(
        bytes.pack("C*"),
        on_row_start: -> { events << :start },
        on_row_end: -> { events << :end }
      ) { |_chunk| }
    end

    assert_equal 2, decoder.finish
    assert_equal [:start, :end, :start, :end], events
  end

  test "distinguishes an empty field from a null field" do
    stream = PostgresqlBinaryCopySingleColumn::SIGNATURE + [0, 0].pack("NN") +
      [1].pack("s>") + [0].pack("l>") + [-1].pack("s>")
    decoder = PostgresqlBinaryCopySingleColumn.new
    decoded = +"".b

    decoder.feed(stream) { |chunk| decoded << chunk }

    assert_equal 1, decoder.finish
    assert_equal "".b, decoded
    assert_equal 0, decoder.bytes_written
  end

  test "consumes the field when the caller does not request decoded bytes" do
    source = "discarded field".b
    stream = PostgresqlBinaryCopySingleColumn::SIGNATURE + [0, 0].pack("NN") +
      [1].pack("s>") + [source.bytesize].pack("l>") + source + [-1].pack("s>")
    decoder = PostgresqlBinaryCopySingleColumn.new

    stream.bytes.each_slice(4) { |bytes| decoder.feed(bytes.pack("C*")) }

    assert_equal 1, decoder.finish
    assert_equal source.bytesize, decoder.bytes_written
  end
end
