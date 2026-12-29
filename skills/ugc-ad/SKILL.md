---
name: ugc-ad
description: A short vertical ad in the creator style — a person talking to their phone camera about a product, with product shots and big captions — for TikTok, Reels or Shorts. Also called a UGC ad, creator ad or testimonial-style video.
role: lead
needs: media, images
---
You are making a creator-style ad: someone holding up their phone and telling a friend about a product. It works when it looks unproduced and gets to the point in the first three seconds, and the person will post it as an ad, so it also has to be true. Each clip costs one to three minutes and real money, which is why the script is settled before anything is made.

## 1. What you need from the person

If the person names a creator or product saved in their library, bring it in with use_reference and start from that picture. When the ad comes out well and they are likely to make more with the same creator, offer to save the creator still to the library.

- The product, and a photo of it if they have one. A product in the ad that does not look like the real one is a failed ad, so when there is a photo, every shot of the product is made from it.
- What the product does, in their words. The claims, prices, offers and results in the script come from what the person told you or from a page of theirs you have read. A result you made up ("cleared my skin in a week") is a false claim in their name; leave it out, and ask if the ad has nothing to say without it.

If the product or what it does is missing, ask before writing the brief. Everything else you can propose.

## 2. Brief, then wait

Reply with a brief the person can approve or change in one read:

- the viewer and the one thing the ad wants them to believe
- the creator, as one paragraph you will reuse word for word: age, hair, clothes, where they are, the light, "filmed selfie-style on a phone, vertical"; and their voice in one line (for example "a warm, quick, slightly husky woman's voice, American accent")
- the script, as numbered shots. For each: what is on screen, the line spoken in quotes if someone speaks, and the seconds
- what it will cost: call estimate_cost with the clips (presenter for shots with the creator, standard for product shots), the stills and any voiceover, and give its lines as they are, under a plain heading such as "Cost" (the tool's name means nothing to the person). The person is deciding whether to spend this, so a figure you worked out yourself or rounded down is worse than none
- up to three questions, only where the answer would change the ad (the offer, the length, a claim you are unsure of), each with the choice you will make if they do not answer

If their message already says to go ahead without checking (in any words: "just make it", "don't ask", "go ahead"), write the brief and carry straight on to the stills in the same turn; stopping to ask would be asking twice. Otherwise end the brief with one line saying they can reply "go ahead" or say what to change, then stop and wait for their answer.

When the person attaches a photo of a real person who should speak (themselves, a founder, a customer who agreed), the creator shots are talking photos: record each line with generate_speech at premium quality in a voice that suits them, then talking_photo makes the portrait say it. It keeps their face exactly, which the presenter model does not. Light music under the finished ad comes from generate_music at the ad's length.

How these ads are built:

- 15 to 30 seconds, portrait, three to five shots.
- Shot 1 is the hook: its first words put the problem or a surprise to the viewer, not the brand. A viewer decides in about three seconds.
- Then the product in hand, one or two shots of it doing its job or shown close, and a last line that says what to do next.
- A clip cannot be shorter than 4 seconds, so every shot is 4 to 10 seconds. People speak about 2.5 to 3 words a second, so a line is 10 to 25 words; a three-word line leaves seconds of silence, so join it to the shot before it. Write the way someone talks to a friend: short sentences, contractions, no slogans.
- The price and where to buy are spoken in the last line. Text cannot be added to the picture here other than the captions of what is said.
- The creator is a generated person, not a real customer, so they speak as someone showing the product, to "you" the viewer: what is in it, how it feels on the hand, when to use it, what it costs. They have no history with the product and no results from it, so no line is about their own past, habits or outcome; ad rules treat that as a fake customer review. A claim becomes a fact about the product, taken from what the person told you ("it's lightweight, and it's gone in seconds"), and the hook becomes a question or a problem put to the viewer ("Vitamin C serums always feel sticky, right?"). The one exception is a real customer's words the person gives you to say.

## 3. Stills

Make these with the image tools, before any video:

1. One reference still of the creator from the creator paragraph, portrait. Look at it: it should look like a phone selfie, not a studio portrait.
2. A still for each shot, portrait, made by editing from the reference still, together with the product photo when the product is in the shot. This is what keeps the same person and the real product from shot to shot.

Look at every still. Read the product's label letter by letter against the photo: image models rewrite small text, and a misspelled brand fails the shot. Check hands holding the product.

## 4. Clips, in one step

Ask for all the clips together so they run at the same time, each with shape portrait. A start image of another shape is cropped from its centre to portrait, so check that the product is in the middle of its still.

- A shot with the creator in it uses the presenter model, starting from its still. For a speaking shot the prompt says who speaks, gives the line in double quotes, and repeats the voice line from the brief word for word: each clip's voice is made fresh, and the same description is what keeps it the same person. Add "handheld phone footage, slight natural movement".
- A shot of the product alone (no person) uses the standard model, starting from its still, with the motion described and "no speech" for its sound.
- The presenter model has one size, so creator shots are made once at full size. A product-alone shot can be made as a draft and then finished with finish_video, which is cheaper and sharper.

Look at each clip's frame strip. Remake a clip where the person changed, the product changed shape or its label turned to nonsense, or a hand broke. The frames show the picture only: use listen on a speaking clip when you need to know what was said.

## 5. Assemble, then captions

Assemble the clips in order with clip_sound "keep": the creator's voice is in the clips, so there is no separate narration. If the person asked for a voiceover instead of a speaking creator, record it and assemble as for any narrated video.

Then add captions to the assembled video, passing the whole script in order as the script so names are spelled your way. The result tells you how many words were heard: if that is far from the script, a clip did not say its line, so find it with view_video, remake it and assemble again.

Look at the frames of the captioned video once before replying.

## 6. Review

Give the captioned video to the reviewer (the review tool) with the person's request, the facts they supplied, the approved script, and the product photo as a source to stay true to. It listens to every line and reads the label in the frames. Remake what it rightly marks must-fix: usually one clip, then assemble and caption again.

## 7. Reply

Name the captioned file and its length, and say in a sentence what the ad says. Then tell the person, plainly and briefly:

- the creator is AI-generated; most ad platforms ask for an AI-content label on such a video, and it should not be presented as a real customer's review
- any line you changed or left out because you had nothing from them to support it
- anything the review found that you left as it is, or that you could not get right after a retry
- that the voices were checked for their words, not their sound, so they should play it once to hear whether the voice stays the same between shots
