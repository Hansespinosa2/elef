require "tempfile"

module DocumentLinks
  # Reads authoritative Work source in bounded chunks for migration-time link
  # indexing. PostgreSQL uses binary COPY to transfer the source once into a
  # temporary file, then parses it after COPY has closed so link batches can be
  # written on the same connection. SQLite uses byte-oriented bounded substr
  # reads for the compatibility lane.
  class SourceChunks
    SQLITE_CHUNK_BYTES = 1024 * 1024
    POSTGRES_CHUNK_CHARS = 16_384

    def initialize(work_id)
      @work_id = work_id
    end

    def each
      return enum_for(__method__) unless block_given?

      if Work.connection.adapter_name == "PostgreSQL"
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
      query = <<~SQL.squish
        WITH source_value AS MATERIALIZED (
          SELECT source AS value
          FROM #{table}
          WHERE #{id_column} = #{connection.quote(@work_id)}
        )
        SELECT convert_to(substring(source_value.value FROM chunks.start + 1 FOR #{POSTGRES_CHUNK_CHARS}), 'UTF8')
        FROM source_value
        CROSS JOIN LATERAL generate_series(
          0,
          greatest(char_length(source_value.value) - 1, 0),
          #{POSTGRES_CHUNK_CHARS}
        ) AS chunks(start)
        ORDER BY chunks.start
      SQL
      decoder = PostgresqlBinaryCopySingleTextColumn.new
      raw_connection = connection.raw_connection
      Tempfile.create("elef-work-source") do |file|
        file.binmode
        raw_connection.copy_data("COPY (#{query}) TO STDOUT WITH (FORMAT binary)") do
          while (chunk = raw_connection.get_copy_data)
            decoder.feed(chunk) { |bytes| file.write(bytes) }
          end
        end
        raise ArgumentError, "expected a Work source row" unless decoder.finish.positive?

        file.flush
        file.rewind
        while (chunk = file.read(SQLITE_CHUNK_BYTES))
          yield chunk
        end
      end
    end

    def each_sqlite_chunk
      offset = 1
      loop do
        source = Work.unscoped.where(id: @work_id).pick(
          Arel.sql("substr(CAST(source AS BLOB), #{offset}, #{SQLITE_CHUNK_BYTES})")
        )
        break if source.nil? || source.empty?

        yield source.b
        offset += source.bytesize
      end
    end
  end
end
