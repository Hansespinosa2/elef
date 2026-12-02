require "test_helper"

class PostgreSQLBinaryCopySingleTextColumnTest < ActiveSupport::TestCase
  test "decodes a streamed text field across arbitrary protocol chunk boundaries" do
    source = "alpha😀beta".b
    stream = PostgresqlBinaryCopySingleTextColumn::SIGNATURE + [0, 0].pack("NN") +
      [1].pack("s>") + [source.bytesize].pack("l>") + source + [-1].pack("s>")
    decoder = PostgresqlBinaryCopySingleTextColumn.new
    decoded = +"".b

    stream.bytes.each_slice(3) do |bytes|
      decoder.feed(bytes.pack("C*")) { |chunk| decoded << chunk }
    end

    assert_equal 1, decoder.finish
    assert_equal source, decoded
    assert_equal source.bytesize, decoder.bytes_written
  end

  test "distinguishes an empty field from a null field" do
    stream = PostgresqlBinaryCopySingleTextColumn::SIGNATURE + [0, 0].pack("NN") +
      [1].pack("s>") + [0].pack("l>") + [-1].pack("s>")
    decoder = PostgresqlBinaryCopySingleTextColumn.new
    decoded = +"".b

    decoder.feed(stream) { |chunk| decoded << chunk }

    assert_equal 1, decoder.finish
    assert_equal "".b, decoded
    assert_equal 0, decoder.bytes_written
  end

  test "consumes the field when the caller does not request decoded bytes" do
    source = "discarded field".b
    stream = PostgresqlBinaryCopySingleTextColumn::SIGNATURE + [0, 0].pack("NN") +
      [1].pack("s>") + [source.bytesize].pack("l>") + source + [-1].pack("s>")
    decoder = PostgresqlBinaryCopySingleTextColumn.new

    stream.bytes.each_slice(4) { |bytes| decoder.feed(bytes.pack("C*")) }

    assert_equal 1, decoder.finish
    assert_equal source.bytesize, decoder.bytes_written
  end
end
