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
  MAX_CANDIDATE_GRAMS = 8

  module_function

  # Yield each field's distinct one- and two-codepoint grams. If a field has
  # too many distinct grams, discard that field's partial postings and record
  # its bit for an exact, bounded candidate fallback at query time.
  def each_field(fields, full_overflow_fields: {})
    overflow_mask = 0
    fields.each do |field, value|
      field = field.to_s
      bit = FIELDS.fetch(field)
      grams = Set.new
      previous = nil
      overflow = false
      catch(:too_many_grams) do
        if full_overflow_fields.key?(field)
          # Keep normalized adjacency across independently normalized windows;
          # a stripped run of combining marks can span any number of windows.
          previous_variants = nil
          WorkSearchText.each_normalized_chunk(full_overflow_fields.fetch(field)) do |chunk|
            chunk.each_char do |character|
              variants = contextual_sigma_variants(character)
              grams.merge(variants)
              if previous_variants
                previous_variants.product(variants) { |pair| grams << pair.join }
              end
              if grams.length > MAX_SHORT_GRAMS_PER_FIELD
                overflow = true
                throw :too_many_grams
              end
              previous_variants = variants
            end
          end
        else
          value.to_s.each_char do |character|
            grams << character
            grams << "#{previous}#{character}" if previous
            if grams.length > MAX_SHORT_GRAMS_PER_FIELD
              overflow = true
              throw :too_many_grams
            end
            previous = character
          end
        end
      end
      grams.clear if overflow
      overflow_mask |= (1 << bit) if overflow
      yield field, grams, overflow
    end
    overflow_mask
  end

  def insert_for_work!(work_id:, workspace_id:, fields:, full_overflow_fields: {})
    overflow_mask = each_field(fields, full_overflow_fields:) do |field, grams, overflow|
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

  def candidate_grams(clause)
    characters = clause.to_s.each_char.to_a
    return characters if characters.length == 1

    bigrams = characters.each_cons(2).filter_map do |pair|
      pair.join unless pair.include?(" ")
    end.uniq
    candidates = if bigrams.empty?
      characters.reject { |character| character == " " }.uniq
    else
      bigrams
    end
    return candidates if candidates.length <= MAX_CANDIDATE_GRAMS

    positions = (0...MAX_CANDIDATE_GRAMS).map do |index|
      (index * (candidates.length - 1).to_f / (MAX_CANDIDATE_GRAMS - 1)).round
    end
    positions.uniq.map { |position| candidates.fetch(position) }
  end

  def contextual_sigma_variants(character)
    %w[σ ς].include?(character) ? %w[σ ς] : [character]
  end
end
