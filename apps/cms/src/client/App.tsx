import { type ComponentType, lazy, Suspense } from "react";
import { createBrowserRouter, RouterProvider } from "react-router-dom";
import { Layout } from "./components/Layout";

function lazyPage<TModule>(
  loader: () => Promise<TModule>,
  pick: (module: TModule) => ComponentType
) {
  const Component = lazy(async () => ({ default: pick(await loader()) }));
  return (
    <Suspense
      fallback={
        <div className="center-screen">
          <span className="spinner" />
          载入中…
        </div>
      }
    >
      <Component />
    </Suspense>
  );
}

const router = createBrowserRouter([
  {
    path: "/memos/quick",
    element: lazyPage(
      () => import("./pages/QuickMemoPage"),
      (m) => m.QuickMemoPage
    )
  },
  {
    path: "/",
    element: <Layout />,
    children: [
      {
        index: true,
        element: lazyPage(
          () => import("./pages/DashboardPage"),
          (m) => m.DashboardPage
        )
      },
      {
        path: "posts",
        element: lazyPage(() => import("./pages/PostsPage"), (m) => m.PostsPage)
      },
      {
        path: "posts/new",
        element: lazyPage(
          () => import("./pages/NewPostPage"),
          (m) => m.NewPostPage
        )
      },
      {
        path: "posts/:id",
        element: lazyPage(
          () => import("./pages/EditorPage"),
          (m) => m.EditorPage
        )
      },
      {
        path: "memos",
        element: lazyPage(() => import("./pages/MemosPage"), (m) => m.MemosPage)
      },
      {
        path: "groups",
        element: lazyPage(
          () => import("./pages/GroupsPage"),
          (m) => m.GroupsPage
        )
      },
      {
        path: "groups/:id",
        element: lazyPage(
          () => import("./pages/GroupDetailPage"),
          (m) => m.GroupDetailPage
        )
      },
      {
        path: "media",
        element: lazyPage(() => import("./pages/MediaPage"), (m) => m.MediaPage)
      },
      {
        path: "settings",
        element: lazyPage(
          () => import("./pages/SettingsPage"),
          (m) => m.SettingsPage
        )
      }
    ]
  }
]);

export function App() {
  return <RouterProvider router={router} />;
}
