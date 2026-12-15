require "test_helper"
require "timeout"

class WorkSearchShortGramConcurrencyTest < ActiveSupport::TestCase
  self.use_transactional_tests = false

  test "alias refresh cannot replace postings from a concurrent source save" do
    skip unless ActiveRecord::Base.connection.adapter_name == "PostgreSQL"

    workspace = Workspace.default
    document = Document.create!(
      workspace: workspace,
      title: "Short gram concurrency #{SecureRandom.hex(4)}",
      source: "# Original"
    )
    DocumentAlias.transaction do
      Work.authorize_derived_metadata_writer!
      DocumentAlias.insert_all!([{
        work_id: document.id,
        workspace_id: workspace.id,
        alias_name: "Concurrent alias",
        created_at: Time.current,
        updated_at: Time.current
      }])
    end
    document = Work.find(document.id)

    alias_refresh_entered = Queue.new
    resume_alias_refresh = Queue.new
    original_sync = document.method(:sync_search_short_grams)
    document.define_singleton_method(:sync_search_short_grams) do |*arguments|
      alias_refresh_entered << true
      resume_alias_refresh.pop
      original_sync.call(*arguments)
    end

    alias_thread = Thread.new do
      ActiveRecord::Base.connection_pool.with_connection { document.refresh_search_aliases! }
    end
    Timeout.timeout(10) { alias_refresh_entered.pop }

    update_started = Queue.new
    update_finished = Queue.new
    save_thread = Thread.new do
      ActiveRecord::Base.connection_pool.with_connection do
        update_started << true
        Work.find(document.id).update!(source: "# Current\n\nqz")
      end
      update_finished << true
    end
    Timeout.timeout(10) { update_started.pop }
    finished_before_alias_commit = begin
      Timeout.timeout(1) { update_finished.pop }
      true
    rescue Timeout::Error
      false
    end

    resume_alias_refresh << true
    Timeout.timeout(10) { alias_thread.value }
    Timeout.timeout(10) { save_thread.value }

    assert_not finished_before_alias_commit, "the source save should wait for the alias-derived row lock"
    assert WorkSearch.call("qz", workspace: workspace).any? { |result| result[:id] == document.id }
  ensure
    resume_alias_refresh << true if resume_alias_refresh
    begin
      [alias_thread, save_thread].compact.each do |thread|
        begin
          thread.join(2)
        rescue StandardError
          # The test's `value` calls report worker failures. Cleanup must still
          # join the other worker and remove the non-transactional fixture.
        end
      end
    ensure
      document&.reload&.destroy! if document&.persisted?
    end
  end
end
