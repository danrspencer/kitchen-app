# Kitchen app

A small Home Assistant app (add-on) that shows a household meal-plan website in
the sidebar and stores ratings, cooked marks and shopping ticks. It has no
entities and no dependencies.

This repo holds only the app's code. The website is sent to the app over the
home network by a separate, private project, and each request must be signed.
`kitchen/publish.pub` is the public half of that signing key, so this build only
accepts sites from its owner. To use it yourself, fork it and replace that file
with your own Ed25519 public key.

Code changes are made in the private project and copied here.
