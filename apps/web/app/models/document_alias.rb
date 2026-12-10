class DocumentAlias < ApplicationRecord
  belongs_to :workspace
  belongs_to :work

  validates :alias_name, presence: true
  validates :alias_name, uniqueness: { scope: :workspace_id }

  scope :ordered, -> { order(:alias_name, :id) }

  before_save :authorize_derived_metadata_writer
  before_destroy :authorize_derived_metadata_writer
  after_commit :refresh_work_search_aliases, on: %i[create update destroy]

  private

  def refresh_work_search_aliases
    work_ids = [saved_change_to_work_id? ? saved_change_to_work_id.first : nil, work_id].compact.uniq
    Work.where(id: work_ids).find_each(&:refresh_search_aliases!)
  end

  def authorize_derived_metadata_writer
    Work.authorize_derived_metadata_writer!
  end
end
