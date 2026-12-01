module PresentationsHelper
  # Saved presentation views render read-only blocks. Interactive editor
  # projections are installed by the shared editor runtime in the webview.
  def render_markdown(markdown, work: @presentation, art: false, host_mode: "fixed", bare: true)
    if art
      return Source::Renderer.render_art_block(
        markdown,
        host_mode: host_mode,
        media_resolver: presentation_media_resolver(work)
      )
    end
    return Source::Renderer.render(markdown, bare: bare) unless work&.id

    Source::Renderer.render(markdown, media_resolver: presentation_media_resolver(work), bare: bare)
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

  def total_slides(presentation = nil)
    (presentation || @presentation)&.slides&.length || 0
  end

end
