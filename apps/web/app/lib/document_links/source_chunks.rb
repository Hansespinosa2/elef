require "tempfile"

module DocumentLinks
  # Reads authoritative Work source in bounded chunks for migration-time link
  # indexing. A source already loaded by the migration is sliced in memory;
  # PostgreSQL otherwise uses binary COPY through a temporary file, and SQLite
  # stages one source value in SQLite temporary storage, then yields bounded
  # BLOB rows so an unloaded oversized Work never becomes a Ruby String.
  class SourceChunks
    CHUNK_BYTES = 8 * 1024 * 1024

    def initialize(work_id, source: nil)
      @work_id = work_id
      @source = source
    end

    def each
      return enum_for(__method__) unless block_given?

      if @source
        each_string_chunk(@source) { |chunk| yield chunk }
      elsif Work.connection.adapter_name == "PostgreSQL"
        each_postgresql_chunk { |chunk| yield chunk }
      else
        each_sqlite_chunk { |chunk| yield chunk }
      end
    end

    private

    def each_postgresql_chunk
      connection = Work.connection
      table = connection.quote_table_name(Work.table_name)
      id_column = connection.quote_column_name(Work.primary_key)
      chunk_bytes = CHUNK_BYTES
      query = postgresql_chunk_copy_sql(table, id_column, chunk_bytes)
      decoder = PostgresqlBinaryCopySingleColumn.new
      raw_connection = connection.raw_connection
      Tempfile.create("elef-work-source") do |file|
        file.binmode
        row_header = +"".b
        row_start = nil
        total_bytes = nil
        stream_total_bytes = nil
        current_row_bytes = 0
        row_offsets = []
        raw_connection.copy_data("COPY (#{query}) TO STDOUT WITH (FORMAT binary)") do
          while (chunk = raw_connection.get_copy_data)
            decoder.feed(
              chunk,
              on_row_start: lambda {
                row_header.clear
                row_start = nil
                total_bytes = nil
                current_row_bytes = 0
              },
              on_row_end: lambda {
                raise ArgumentError, "incomplete Work source chunk header" unless row_header.empty?
                raise ArgumentError, "missing Work source chunk header" if row_start.nil? || total_bytes.nil?

                expected_bytes = [chunk_bytes, total_bytes - row_start].min
                raise ArgumentError, "invalid Work source chunk length" unless current_row_bytes == expected_bytes

                row_offsets << row_start
              }
            ) do |bytes|
              if row_header.bytesize < 16
                header_bytes = [16 - row_header.bytesize, bytes.bytesize].min
                row_header << bytes.byteslice(0, header_bytes)
                bytes = bytes.byteslice(header_bytes..).to_s.b
                if row_header.bytesize == 16
                  row_start, total_bytes = row_header.unpack("q>q>")
                  unless row_start >= 0 && total_bytes >= 0 && row_start % chunk_bytes == 0 && row_start <= total_bytes
                    raise ArgumentError, "invalid Work source chunk offset"
                  end
                  if stream_total_bytes && stream_total_bytes != total_bytes
                    raise ArgumentError, "inconsistent Work source chunk length"
                  end
                  stream_total_bytes ||= total_bytes
                  row_header.clear
                end
              end
              next if bytes.empty? || row_start.nil?

              file.seek(row_start + current_row_bytes)
              file.write(bytes)
              current_row_bytes += bytes.bytesize
            end
          end
        end
        rows = decoder.finish
        raise ArgumentError, "expected a Work source row" unless rows.positive?

        expected_start = 0
        row_offsets.sort.each do |start|
          raise ArgumentError, "Work source chunks are incomplete" unless start == expected_start

          expected_start += [chunk_bytes, total_bytes - start].min
        end
        raise ArgumentError, "Work source chunks are incomplete" unless expected_start == stream_total_bytes

        file.truncate(stream_total_bytes)
        file.flush
        file.rewind
        while (chunk = file.read(CHUNK_BYTES))
          yield chunk
        end
      end
    end

    def postgresql_chunk_copy_sql(table, id_column, chunk_bytes)
      connection = Work.connection
      <<~SQL.squish
        WITH RECURSIVE source_value(value) AS MATERIALIZED (
          SELECT convert_to(source, 'UTF8')
          FROM #{table}
          WHERE #{id_column} = #{connection.quote(@work_id)}
        ), chunks(start, piece) AS (
          SELECT 0, substring(source_value.value FROM 1 FOR #{chunk_bytes})
          FROM source_value
          UNION ALL
          SELECT chunks.start + #{chunk_bytes},
            substring(source_value.value FROM chunks.start + #{chunk_bytes + 1} FOR #{chunk_bytes})
          FROM chunks CROSS JOIN source_value
          WHERE chunks.start + #{chunk_bytes} < octet_length(source_value.value)
        )
        SELECT int8send(chunks.start) || int8send(octet_length(source_value.value)) || chunks.piece
        FROM source_value CROSS JOIN chunks
      SQL
    end

    def each_sqlite_chunk
      connection = Work.connection
      table = connection.quote_table_name(Work.table_name)
      id_column = connection.quote_column_name(Work.primary_key)
      chunk_bytes = CHUNK_BYTES
      sql = <<~SQL.squish
        WITH RECURSIVE source_value(value) AS MATERIALIZED (
          SELECT source FROM #{table}
          WHERE #{id_column} = #{connection.quote(@work_id)}
        ), chunks(start, piece) AS (
          SELECT 0, substr(CAST(value AS BLOB), 1, #{chunk_bytes})
          FROM source_value
          WHERE length(CAST(value AS BLOB)) > 0
          UNION ALL
          SELECT chunks.start + #{chunk_bytes},
            substr(CAST(source_value.value AS BLOB), chunks.start + #{chunk_bytes + 1}, #{chunk_bytes})
          FROM chunks CROSS JOIN source_value
          WHERE chunks.start + #{chunk_bytes} < length(CAST(source_value.value AS BLOB))
        )
        SELECT piece FROM chunks
      SQL
      result = connection.raw_connection.prepare(sql).execute
      result.each do |row|
        chunk = row.is_a?(Hash) ? row.fetch("piece") : row.first
        yield chunk.to_s.b
      end
    ensure
      result&.close
    end

    def each_string_chunk(source)
      offset = 0
      while offset < source.bytesize
        chunk = source.byteslice(offset, CHUNK_BYTES)
        yield chunk.b
        offset += chunk.bytesize
      end
    end
  end
end
