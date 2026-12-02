class DocumentAlias < ApplicationRecord
  belongs_to :workspace
  belongs_to :work

  validates :alias_name, presence: true
  validates :alias_name, uniqueness: { scope: :workspace_id }

  scope :ordered, -> { order(:alias_name, :id) }

  after_commit :refresh_work_search_aliases, on: %i[create update destroy]

  private

  def refresh_work_search_aliases
    Work.find_by(id: work_id)&.refresh_search_aliases!
  end
end
