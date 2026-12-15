class DocumentLink < ApplicationRecord
  belongs_to :source_work, class_name: "Work"
  belongs_to :workspace
end
