require "set"

# Small substring candidates mirror the disposable local-store index. PostgreSQL
# trigram indexes cannot narrow one- or two-character LIKE patterns, so these
# bounded distinct-gram postings keep exact HD-07 ranking off a workspace scan.
module WorkSearchShortGrams
  FIELDS = {
    "search_title" => 0,
    "search_aliases" => 1,
    "search_headings" => 2,
    "search_content" => 3
  }.freeze
  MAX_SHORT_GRAMS_PER_FIELD = 100_000
  INSERT_BATCH_SIZE = 1_000

  module_function

  # Yield each field's distinct one- and two-codepoint grams. If a field has
  # too many distinct grams, discard that field's partial postings and record
  # its bit for an exact, bounded candidate fallback at query time.
  def each_field(fields)
    overflow_mask = 0
    fields.each do |field, value|
      bit = FIELDS.fetch(field.to_s)
      grams = Set.new
      previous = nil
      overflow = false
      value.to_s.each_char do |character|
        grams << character
        grams << "#{previous}#{character}" if previous
        if grams.length > MAX_SHORT_GRAMS_PER_FIELD
          grams.clear
          overflow = true
          break
        end
        previous = character
      end
      overflow_mask |= (1 << bit) if overflow
      yield field.to_s, grams, overflow
    end
    overflow_mask
  end

  def insert_for_work!(work_id:, workspace_id:, fields:)
    overflow_mask = each_field(fields) do |field, grams, overflow|
      next if overflow || grams.empty?

      rows = []
      grams.each do |gram|
        rows << {
          work_id: work_id,
          workspace_id: workspace_id,
          field: field,
          gram: gram
        }
        if rows.length >= INSERT_BATCH_SIZE
          WorkSearchShortGram.insert_all!(rows)
          rows.clear
        end
      end
      WorkSearchShortGram.insert_all!(rows) if rows.any?
    end
    overflow_mask
  end
end
