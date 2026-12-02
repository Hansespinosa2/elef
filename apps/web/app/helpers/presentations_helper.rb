module PresentationsHelper
  # Saved presentation views (show/present/print share the slide partials)
  # render bare blocks, exactly like the PPTX export model: no editor-only
  # attributes (`data-editor-*`, `contenteditable`) leak into read-only
  # output. Only the editable projection carries editor chrome.
  def render_markdown(markdown, work: @presentation, art: false, host_mode: "fixed", bare: true, static_python_fence_lines: [], projected: false)
    if art
      return Source::Renderer.render_art_block(
        markdown,
        host_mode: host_mode,
        media_resolver: presentation_media_resolver(work),
        static_python_fence_lines: static_python_fence_lines,
        projected: projected
      )
    end
    unless work&.id
      return Source::Renderer.render(markdown, bare: bare, static_python_fence_lines: static_python_fence_lines, projected: projected)
    end

    Source::Renderer.render(
      markdown,
      media_resolver: presentation_media_resolver(work),
      bare: bare,
      static_python_fence_lines: static_python_fence_lines,
      projected: projected
    )
  end

  def render_editor_block(markdown, editor_block, work: @presentation, static_python_fence_lines: [])
    rendered = render_markdown(
      markdown,
      work: work,
      art: !!editor_block&.dig(:art),
      bare: false,
      static_python_fence_lines: static_python_fence_lines,
      projected: true
    )
    return rendered unless editor_block&.dig(:kind) == "image"

    alt = markdown.to_s.match(/\A\s*!\[([^\]]*)\]/)&.[](1).to_s
    content_tag(:figure, class: "editor-media") do
      safe_join([
        rendered,
        content_tag(:figcaption, alt, class: "editor-media-caption", aria: { label: "Editable image alt text" }, title: "Edit image alt text")
      ])
    end
  end

  def presentation_media_resolver(work)
    return nil unless work&.id

    @media_resolvers ||= {}
    @media_resolvers[work.object_id] ||= WorkAssets.resolver_for(work)
  end

  def position_classes(position, vertical: nil)
    horizontal = position&.horizontal || "left"
    vertical ||= position&.vertical || "top"
    "position-#{horizontal} position-#{vertical}"
  end

  def alignment_value(position)
    return "left" unless position
    return position.horizontal if position.vertical == "top"
    return position.horizontal unless position.vertical_explicit

    "#{position.vertical} #{position.horizontal}"
  end

  def total_slides(presentation = nil)
    (presentation || @presentation)&.slides&.length || 0
  end

  def lineage_depth(presentation, seen = {})
    return 0 unless presentation.parent
    return 0 if seen[presentation.id]

    lineage_depth(presentation.parent, seen.merge(presentation.id => true)) + 1
  end
end
