module DocumentLinks
  class Graph
    def initialize(documents)
      @documents = documents.to_a
    end

    def as_json(*)
      links_by_source = DocumentLink.where(source_work_id: @documents.map(&:id))
        .distinct.pluck(:source_work_id, :target_token).each_with_object(Hash.new { |hash, key| hash[key] = [] }) do |(source_id, target), links|
          links[source_id] << target
        end
      Source::JavascriptRenderer.document_graph(@documents.map do |document|
        portable_aliases = begin
          JSON.parse(document[:search_aliases_raw].presence || "[]")
        rescue JSON::ParserError, TypeError, ActiveModel::MissingAttributeError
          []
        end
        {
          id: document.id,
          title: document.title,
          url: Rails.application.routes.url_helpers.document_path(document),
          documentKey: document.document_key,
          aliases: (Array(portable_aliases) + document.document_aliases.map(&:alias_name)).uniq,
          source: "",
          outgoingLinks: links_by_source[document.id]
        }
      end)
    end
  end
end
