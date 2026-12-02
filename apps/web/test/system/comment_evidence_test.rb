require "application_system_test_case"

class CommentEvidenceTest < ApplicationSystemTestCase
  test "source comments stay in the editor and remain absent from the document preview" do
    source = <<~MARKDOWN.chomp
      # Public heading

      Visible paragraph.

      <!-- draft note
      # Hidden heading

      Secret paragraph.
      -->

      Tail paragraph.
    MARKDOWN
    document = Document.create!(title: "Comment evidence", source: source)

    visit edit_document_path(document, editor_mode: "source")

    assert_field "Markdown source", with: source, wait: 10
    assert_selector ".document-surface h1", text: "Public heading", wait: 10
    assert_selector ".document-surface p", text: "Visible paragraph."
    assert_selector ".document-surface p", text: "Tail paragraph."
    assert_no_selector ".document-surface", text: "Hidden heading"
    assert_no_selector ".document-surface", text: "Secret paragraph."

    page.save_screenshot(system_test_evidence_path("comment-evidence/source-and-preview.png"))
  end
end
