//! Browser-specific mounting and accessible article controls.
use super::{ReaderArticle, proof_article};
use leptos::prelude::*;
#[cfg(not(test))]
use wasm_bindgen::prelude::*;

/// Displays a typed article without interpreting its fields as markup.
#[must_use]
pub fn reader(article: ReaderArticle) -> impl IntoView {
    let (large, set_large) = signal(false);
    let paragraphs = article
        .sections
        .into_iter()
        .map(|section| {
            let image = format!("./assets/glaze-{}.png", section.sample);
            view! {
                <section>
                    <p>{section.text}</p>
                    <img src=image alt="Glaze sample" width="32" height="32"/>
                </section>
            }
        })
        .collect_view();
    view! {
        <main>
            <button aria-pressed=move || large.get().to_string()
                on:click=move |_| set_large.update(|value| *value = !*value)>
                "Large type"
            </button>
            <article aria-labelledby="reader-title" class:large=move || large.get()>
                <h1 id="reader-title">{article.title}</h1>
                <p>{article.intro}</p>
                <p dir="auto">{article.mixed}</p>
                {paragraphs}
                <pre>{article.excerpt}</pre>
            </article>
            <footer><a href="./reader-dependencies.txt">"Third-party notices and source"</a></footer>
        </main>
    }
}

/// Mounts the article and measures time to its first animation frame.
#[cfg_attr(not(test), wasm_bindgen(start))]
pub fn start() {
    mount_to_body(|| reader(proof_article()));
    request_animation_frame(|| {
        mark_ready(
            web_sys::window()
                .and_then(|window| window.performance())
                .as_ref(),
        );
    });
}

fn mark_ready(clock: Option<&web_sys::Performance>) {
    if let Some(clock) = clock {
        let _ = clock.mark("reader-ready");
    }
}

#[cfg(test)]
mod tests {
    use wasm_bindgen::{JsCast as _, UnwrapThrowExt as _};
    use wasm_bindgen_test::{wasm_bindgen_test, wasm_bindgen_test_configure};

    wasm_bindgen_test_configure!(run_in_browser);

    #[wasm_bindgen_test]
    #[allow(
        clippy::future_not_send,
        reason = "DOM nodes and animation frames execute on the browser thread"
    )]
    async fn mounts_literal_content_and_toggles_large_type() {
        let window = leptos::prelude::window();
        let document = leptos::prelude::document();
        let clock = window
            .performance()
            .expect_throw("test browser must expose performance marks");
        clock.clear_marks_with_mark_name("reader-ready");
        super::mark_ready(None);
        assert_eq!(clock.get_entries_by_name("reader-ready").length(), 0);
        super::start();
        let article = document
            .get_elements_by_tag_name("article")
            .item(0)
            .expect_throw("reader article");
        assert_eq!(article.get_elements_by_tag_name("img").length(), 100);
        assert!(
            article
                .query_selector("script,iframe,object,embed")
                .expect_throw("valid restricted-element selector")
                .is_none()
        );
        let button = document
            .get_elements_by_tag_name("button")
            .item(0)
            .expect_throw("large-type control")
            .dyn_into::<web_sys::HtmlElement>()
            .expect_throw("HTML button");
        button.click();
        let frame = js_sys::Promise::new(&mut |resolve, _| {
            window
                .request_animation_frame(&resolve)
                .expect_throw("schedule assertion frame");
        });
        wasm_bindgen_futures::JsFuture::from(frame)
            .await
            .expect_throw("browser animation frame");
        assert_eq!(
            button.get_attribute("aria-pressed").as_deref(),
            Some("true")
        );
        assert!(article.class_list().contains("large"));
        assert!(clock.get_entries_by_name("reader-ready").length() > 0);
        button.click();
    }
}
