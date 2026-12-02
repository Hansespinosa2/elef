module DocumentLinks
  # Reads authoritative Work source in bounded chunks for migration-time link
  # indexing. PostgreSQL uses binary COPY to avoid materializing a text column
  # in Ruby; SQLite uses byte-oriented bounded substr reads for the compatibility lane.
  class SourceChunks
    SQLITE_CHUNK_BYTES = 1024 * 1024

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
      query = "SELECT convert_to(source, 'UTF8') FROM #{table} WHERE #{id_column} = #{connection.quote(@work_id)}"
      decoder = PostgresqlBinaryCopySingleTextColumn.new
      connection.raw_connection.copy_data("COPY (#{query}) TO STDOUT WITH (FORMAT binary)") do |copy_connection|
        while (chunk = copy_connection.get_copy_data)
          decoder.feed(chunk) { |bytes| yield bytes }
        end
      end
      raise ArgumentError, "expected one Work source row" unless decoder.finish == 1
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
