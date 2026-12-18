-- Reset local swipe history so rerunning this seed produces a fresh deck.
DELETE FROM profile_swipes;
DELETE FROM matches;

WITH names(number, name) AS (
  VALUES
    (1, 'Maya'), (2, 'Alex'), (3, 'Nikol'), (4, 'Daniel'), (5, 'Elena'),
    (6, 'Martin'), (7, 'Sofia'), (8, 'Viktor'), (9, 'Daria'), (10, 'Theo'),
    (11, 'Iva'), (12, 'Adrian'), (13, 'Mila'), (14, 'Nora'), (15, 'Stefan'),
    (16, 'Lina'), (17, 'Kaloyan'), (18, 'Eva'), (19, 'Boris'), (20, 'Tanya'),
    (21, 'Mira'), (22, 'Filip'), (23, 'Yana'), (24, 'Kristian'), (25, 'Vera'),
    (26, 'Sam'), (27, 'Raya'), (28, 'Damian'), (29, 'Lora'), (30, 'Max'),
    (31, 'Gabriela'), (32, 'Emil'), (33, 'Ana'), (34, 'Robin'), (35, 'Teodora'),
    (36, 'Julian'), (37, 'Katerina'), (38, 'Leo'), (39, 'Simona'), (40, 'Nikola'),
    (41, 'Zara'), (42, 'Andrey'), (43, 'Monika'), (44, 'Chris'), (45, 'Valeria'),
    (46, 'Petar'), (47, 'Irina'), (48, 'David'), (49, 'Maria'), (50, 'Toni'),
    (51, 'Yoana'), (52, 'Georgi'), (53, 'Natalia'), (54, 'Miro'), (55, 'Laura'),
    (56, 'Radoslav'), (57, 'Diana'), (58, 'Oscar'), (59, 'Victoria'), (60, 'Aaron'),
    (61, 'Alina'), (62, 'Mateo'), (63, 'Reneta'), (64, 'Ivan'), (65, 'Selina'),
    (66, 'Lukas'), (67, 'Nevena'), (68, 'Marco'), (69, 'Tereza'), (70, 'Denis'),
    (71, 'Klara'), (72, 'Anton'), (73, 'Elisa'), (74, 'Pavel'), (75, 'Roxana'),
    (76, 'Niko'), (77, 'Amelia'), (78, 'Deyan'), (79, 'Isabel'), (80, 'Milan'),
    (81, 'Karina'), (82, 'Aleks'), (83, 'Noemi'), (84, 'Valentin'), (85, 'Lilia'),
    (86, 'Tomas'), (87, 'Bianca'), (88, 'Simeon'), (89, 'Ariana'), (90, 'Mihail'),
    (91, 'Elina'), (92, 'Gabriel'), (93, 'Ralitsa'), (94, 'Victor'), (95, 'Carmen'),
    (96, 'Bojan'), (97, 'Emilia'), (98, 'Nathan'), (99, 'Tia'), (100, 'Konstantin'),
    (101, 'Todor'), (102, 'Charlie'), (103, 'Zornitsa'), (104, 'Vasil'), (105, 'Jules'),
    (106, 'Elitsa'), (107, 'Hristo'), (108, 'Sasha'), (109, 'Boryana'), (110, 'Iliyan'),
    (111, 'Jamie'), (112, 'Radina'), (113, 'Svetoslav'), (114, 'Avery'), (115, 'Dessislava'),
    (116, 'Dimitar'), (117, 'Morgan'), (118, 'Petya'), (119, 'Asen'), (120, 'Riley'),
    (121, 'Snezhana'), (122, 'Yordan'), (123, 'Cameron'), (124, 'Galina'), (125, 'Plamen'),
    (126, 'Quinn'), (127, 'Violeta'), (128, 'Stoyan'), (129, 'Ellis'), (130, 'Tsvetelina'),
    (131, 'Nedko'), (132, 'Reese'), (133, 'Silvia'), (134, 'Lyubomir'), (135, 'River'),
    (136, 'Daniela'), (137, 'Sasho'), (138, 'Rowan'), (139, 'Polina'), (140, 'Rumen'),
    (141, 'Skyler'), (142, 'Vesela'), (143, 'Atanas'), (144, 'Casey'), (145, 'Mariana'),
    (146, 'Biser'), (147, 'Drew'), (148, 'Siyana'), (149, 'Nikolay'), (150, 'Remy'),
    (151, 'Kristina'), (152, 'Valeri'), (153, 'Jesse'), (154, 'Antonia'), (155, 'Svetlin'),
    (156, 'Ari'), (157, 'Yuliana'), (158, 'Krasimir'), (159, 'Finley'), (160, 'Rositsa'),
    (161, 'Ivo'), (162, 'Taylor'), (163, 'Magdalena'), (164, 'Dobromir'), (165, 'Emery'),
    (166, 'Liliya'), (167, 'Zdravko'), (168, 'Cleo'), (169, 'Silvana'), (170, 'Kiril'),
    (171, 'Sage'), (172, 'Vanya'), (173, 'Boyan'), (174, 'Auden'), (175, 'Milena'),
    (176, 'Spas'), (177, 'Lee'), (178, 'Ralina'), (179, 'Ventsislav'), (180, 'Blair'),
    (181, 'Rumyana'), (182, 'Mihael'), (183, 'Kit'), (184, 'Stela'), (185, 'Tihomir'),
    (186, 'Marin'), (187, 'Nadezhda'), (188, 'Yavor'), (189, 'Wren'), (190, 'Emiliya'),
    (191, 'Nayden'), (192, 'Frankie'), (193, 'Yoanna'), (194, 'Zlatin'), (195, 'Indigo'),
    (196, 'Viktoria'), (197, 'Nikifor'), (198, 'Ash'), (199, 'Ekaterina'), (200, 'Matey')
)
INSERT INTO users (
  id,
  email,
  created_at,
  updated_at,
  name,
  bio,
  gender,
  birthdate,
  profile_image_url,
  profile_completed,
  profile_skipped,
  location,
  occupation,
  education,
  relationship_goal,
  height_cm,
  interests_json
)
SELECT
  printf('local-discovery-%03d', number),
  printf('discovery-%03d@local.twease.test', number),
  CAST(strftime('%s', 'now') AS INTEGER),
  CAST(strftime('%s', 'now') AS INTEGER) - number,
  name,
  CASE number % 6
    WHEN 0 THEN 'Always ready for a new restaurant, a long walk, and a good conversation.'
    WHEN 1 THEN 'Usually outdoors on weekends and experimenting in the kitchen on weeknights.'
    WHEN 2 THEN 'Music, books, spontaneous trips, and finding the best coffee in the city.'
    WHEN 3 THEN 'Curious about people and places. Currently learning something new every month.'
    WHEN 4 THEN 'Equal parts city explorer and quiet night at home with a film.'
    ELSE 'I value kindness, humor, and people who are excited about what they do.'
  END,
  CASE number % 3 WHEN 0 THEN 'non-binary' WHEN 1 THEN 'female' ELSE 'male' END,
  date('now', printf('-%d years', 21 + (number % 24)), printf('-%d days', number * 7)),
  NULL,
  1,
  0,
  CASE number % 6
    WHEN 0 THEN 'Sofia'
    WHEN 1 THEN 'Plovdiv'
    WHEN 2 THEN 'Varna'
    WHEN 3 THEN 'Burgas'
    WHEN 4 THEN 'Veliko Tarnovo'
    ELSE 'Ruse'
  END,
  CASE number % 8
    WHEN 0 THEN 'Product designer'
    WHEN 1 THEN 'Software engineer'
    WHEN 2 THEN 'Architect'
    WHEN 3 THEN 'Teacher'
    WHEN 4 THEN 'Photographer'
    WHEN 5 THEN 'Doctor'
    WHEN 6 THEN 'Marketing specialist'
    ELSE 'Chef'
  END,
  CASE number % 4
    WHEN 0 THEN 'Sofia University'
    WHEN 1 THEN 'Technical University'
    WHEN 2 THEN 'New Bulgarian University'
    ELSE 'University of National and World Economy'
  END,
  CASE number % 4
    WHEN 0 THEN 'long-term'
    WHEN 1 THEN 'short-term-open-long'
    WHEN 2 THEN 'friendship'
    ELSE 'figuring-out'
  END,
  158 + (number % 38),
  CASE number % 6
    WHEN 0 THEN '["Hiking","Coffee","Live music"]'
    WHEN 1 THEN '["Cooking","Travel","Dogs"]'
    WHEN 2 THEN '["Books","Film","Museums"]'
    WHEN 3 THEN '["Cycling","Photography","Street food"]'
    WHEN 4 THEN '["Yoga","Dancing","Nature"]'
    ELSE '["Running","Board games","Concerts"]'
  END
FROM names
WHERE true
ON CONFLICT(id) DO UPDATE SET
  email = excluded.email,
  updated_at = excluded.updated_at,
  name = excluded.name,
  bio = excluded.bio,
  gender = excluded.gender,
  birthdate = excluded.birthdate,
  profile_completed = excluded.profile_completed,
  profile_skipped = excluded.profile_skipped,
  location = excluded.location,
  occupation = excluded.occupation,
  education = excluded.education,
  relationship_goal = excluded.relationship_goal,
  height_cm = excluded.height_cm,
  interests_json = excluded.interests_json;

-- Every fifth seeded profile has already liked each real local account.
-- Swiping right on one of these profiles produces a match.
INSERT INTO profile_swipes (
  user_id,
  profile_id,
  direction,
  created_at,
  matched
)
SELECT
  seeded.id,
  local_user.id,
  'right',
  CAST(strftime('%s', 'now') AS INTEGER),
  0
FROM users AS seeded
CROSS JOIN users AS local_user
WHERE seeded.id LIKE 'local-discovery-%'
  AND CAST(substr(seeded.id, -3) AS INTEGER) % 5 = 0
  AND local_user.id NOT LIKE 'local-discovery-%'
  AND local_user.email NOT LIKE '%@local.twease.test'
ON CONFLICT(user_id, profile_id) DO UPDATE SET
  direction = excluded.direction,
  created_at = excluded.created_at,
  matched = excluded.matched;
