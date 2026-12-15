class WorkSearchOverflowChunk < ApplicationRecord
  self.table_name = "work_search_overflow_chunks"
  self.primary_key = nil

  CHUNK_BYTES = 1024 * 1024
  OVERFLOW_FIELDS = {
    "headings" => 4,
    "content" => 8
  }.freeze
  INSERT_BATCH_SIZE = 8

  # Call inside the Work save or metadata backfill transaction so a query sees
  # either the old complete generation or the new one. The Markdown source is
  # still authoritative; these rows are disposable overflow-search material.
  def self.replace_for_work!(work_id:, lock_version:, overflow_mask:, source:, headings:)
    transaction do
      where(work_id: work_id).delete_all
      fields = { "headings" => headings.to_s, "content" => source.to_s }

      OVERFLOW_FIELDS.each do |field, bit|
        next if (overflow_mask.to_i & bit).zero?

        rows = []
        each_utf8_chunk(fields.fetch(field)) do |chunk_index, start_byte, chunk_text, last_chunk|
          rows << {
            work_id: work_id,
            lock_version: lock_version,
            field: field,
            chunk_index: chunk_index,
            start_byte: start_byte,
            chunk_text: chunk_text,
            is_last: last_chunk
          }
          if rows.length >= INSERT_BATCH_SIZE
            insert_all!(rows, record_timestamps: false)
            rows.clear
          end
        end
        insert_all!(rows, record_timestamps: false) if rows.any?
      end
    end
  end

  def self.each_utf8_chunk(value)
    return enum_for(__method__, value) unless block_given?

    bytesize = value.bytesize
    start_byte = 0
    chunk_index = 0

    while start_byte < bytesize
      end_byte = [start_byte + CHUNK_BYTES, bytesize].min
      if end_byte < bytesize
        end_byte -= 1 while (value.getbyte(end_byte) & 0xc0) == 0x80
      end

      yield chunk_index, start_byte, value.byteslice(start_byte, end_byte - start_byte), end_byte == bytesize
      start_byte = end_byte
      chunk_index += 1
    end
  end
end
