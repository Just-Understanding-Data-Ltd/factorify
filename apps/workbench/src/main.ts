/// <reference types="vite/client" />
import "effect/ui/html/HtmlHead";
import "./style.css";
import { Effect, Layer } from "effect";
import { Router } from "effect/ui";
import { BrowserHost, BrowserRouter } from "effect/ui/html";
import { App } from "@wb/app/app";
import { WorkbenchServicesLayer } from "@wb/app/services";
import { WorkbenchRoute } from "@wb/lib/routes";

const rootElement = document.getElementById("root");

if (rootElement) {
  const AppLayer = BrowserHost.mount(App, Router.props(WorkbenchRoute), rootElement).pipe(
    Layer.provide(BrowserRouter.layer({ routes: WorkbenchRoute })),
    Layer.provide(WorkbenchServicesLayer),
  );
  Effect.runFork(Layer.launch(AppLayer));
}
