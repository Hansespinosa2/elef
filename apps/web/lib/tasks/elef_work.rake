namespace :elef do
  namespace :work do
    desc "Import an exported Elef work package without replacing existing work"
    task :import, [:package] => :environment do |_task, arguments|
      package_path = arguments[:package].presence || ENV["PACKAGE"]
      abort "Usage: bin/rails 'elef:work:import[path/to/work.zip]'" if package_path.blank?

      work = WorkPackage::Importer.call(package_path)
      puts "Imported #{work.kind} #{work.id}: #{work.title}"
    end

    desc "Import rows from a legacy presentations table when one is still available"
    task import_legacy: :environment do
      imported = LegacyPresentationImporter.call
      puts "Imported #{imported} legacy works"
    end

    desc "Rebuild disposable search, preview, and backlink projections from Markdown"
    task rebuild_derived_metadata: :environment do
      migration_path = Rails.root.join("db/migrate/20261201090000_add_large_library_search_metadata.rb")
      require migration_path.to_s
      AddLargeLibrarySearchMetadata.rebuild_derived_metadata!
      puts "Rebuilt derived metadata for all Works"
    end
  end
end
