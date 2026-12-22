module Source
  module Renderer
    module_function

    def render(markdown, media_resolver: nil, bare: false, static_python_fence_lines: [], projected: false)
      Source::JavascriptRenderer.render(
        markdown,
        media_resolver: media_resolver,
        bare: bare,
        static_python_fence_lines: static_python_fence_lines,
        projected: projected
      ).html_safe
    end

    def render_art_block(markdown, horizontal: false, host_mode: "flowing", media_resolver: nil, document_nodes: [], static_python_fence_lines: [], projected: false)
      Source::JavascriptRenderer.render_art_block(
        markdown,
        host_mode: host_mode,
        horizontal: horizontal,
        media_resolver: media_resolver,
        document_nodes: document_nodes,
        static_python_fence_lines: static_python_fence_lines,
        projected: projected
      ).html_safe
    end
  end
end
